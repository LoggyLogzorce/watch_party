package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"math"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

const (
	// Время, разрешенное для записи сообщения клиенту
	writeWait = 10 * time.Second

	// Время, разрешенное для чтения следующего pong-сообщения от клиента
	pongWait = 60 * time.Second

	// Период отправки пингов клиенту (должен быть меньше pongWait)
	pingPeriod = (pongWait * 5) / 10

	// Максимальный размер сообщения от клиента (512 байт для MVP за глаза)
	maxMessageSize = 512
)

// Message — структура события от плеера или чата
type Message struct {
	Action string  `json:"action"` // "play", "pause", "seek", "chat"
	Time   float64 `json:"time"`   // текущее время видео
	Text   string  `json:"text"`   // для чата
	UserID string  `json:"userId"`
}

type Client struct {
	ID   string
	Conn *websocket.Conn
	Send chan Message
	Room *Room
}

type Room struct {
	ID         string
	Clients    map[*Client]bool
	Broadcast  chan Message
	Register   chan *Client
	Unregister chan *Client
	mu         sync.Mutex
	lastMsg    map[string]lastEvent
}

type lastEvent struct {
	action string
	time   float64
	sentAt time.Time
}

// Менеджер всех комнат
type Hub struct {
	Rooms map[string]*Room
	mu    sync.Mutex
}

var hub = Hub{Rooms: make(map[string]*Room)}

var upgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool { return true }, // В MVP разрешаем всем
}

func handleWebSocket(c *gin.Context) {
	roomID := c.Param("roomId")
	userID := c.Query("userId") // передаём из расширения

	w, r := c.Writer, c.Request
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println("Ошибка апгрейда до WS:", err)
		return
	}

	hub.mu.Lock()
	room, exists := hub.Rooms[roomID]
	if !exists {
		room = &Room{
			ID:         roomID,
			Clients:    make(map[*Client]bool),
			Broadcast:  make(chan Message),
			Register:   make(chan *Client),
			Unregister: make(chan *Client),
		}
		hub.Rooms[roomID] = room
		go room.Run()
	}
	hub.mu.Unlock()

	client := &Client{ID: userID, Conn: conn, Send: make(chan Message, 256), Room: room}
	room.Register <- client

	// Чтение сообщений от этого клиента (из расширения)
	go client.readPump()
	// Запись сообщений этому клиенту (от сервера)
	go client.writePump()
}

func main() {
	r := gin.Default()

	// Разрешаем CORS (чтобы расширение могло делать запросы к localhost)
	r.Use(func(c *gin.Context) {
		c.Writer.Header().Set("Access-Control-Allow-Origin", "*")
		c.Writer.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		c.Next()
	})

	// Эндпоинт для создания новой комнаты
	r.POST("/api/rooms", func(c *gin.Context) {
		roomID := generateRoomID()

		// Возвращаем ID созданной комнаты
		c.JSON(http.StatusOK, gin.H{
			"roomId": roomID,
		})
	})

	r.GET("/ws/:roomId", handleWebSocket)
	r.Run(":8080")
}

// Реализация readPump и writePump — стандартная для gorilla/websocket.
// В readPump мы делаем: room.Broadcast <- msg
// В writePump мы делаем: c.Conn.WriteJSON(msg)

func (r *Room) Run() {
	for {
		select {
		case client := <-r.Register:
			r.mu.Lock()
			r.Clients[client] = true
			r.mu.Unlock()
			log.Printf("Клиент %s подключился к комнате %s", client.ID, r.ID)

		case client := <-r.Unregister:
			r.mu.Lock()
			if _, ok := r.Clients[client]; ok {
				delete(r.Clients, client)
				close(client.Send)
				log.Printf("Клиент %s отключился", client.ID)
			}
			r.mu.Unlock()

		case message := <-r.Broadcast:
			r.mu.Lock()

			// Дедупликация: одинаковое действие с тем же временем за последние 300мс — пропускаем
			key := message.UserID
			if prev, ok := r.lastMsg[key]; ok {
				sameAction := prev.action == message.Action
				sameTime := math.Abs(prev.time-message.Time) < 1.0
				fresh := time.Since(prev.sentAt) < 300*time.Millisecond
				if sameAction && sameTime && fresh {
					r.mu.Unlock()
					continue
				}
			}

			if r.lastMsg == nil {
				r.lastMsg = make(map[string]lastEvent)
			}
			r.lastMsg[key] = lastEvent{
				action: message.Action,
				time:   message.Time,
				sentAt: time.Now(),
			}

			for client := range r.Clients {
				if client.ID == message.UserID {
					continue
				}
				select {
				case client.Send <- message:
				default:
					close(client.Send)
					delete(r.Clients, client)
				}
			}
			r.mu.Unlock()
		}
	}
}

// readPump качает сообщения из вебсокета в хаб комнаты.
// Запускается в отдельной горутине для каждого соединения.
func (c *Client) readPump() {
	defer func() {
		c.Room.Unregister <- c
		c.Conn.Close()
	}()

	c.Conn.SetReadLimit(maxMessageSize)
	c.Conn.SetReadDeadline(time.Now().Add(pongWait))
	c.Conn.SetPongHandler(func(string) error {
		c.Conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		_, messageBytes, err := c.Conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("Ошибка чтения вебсокета: %v", err)
			}
			break
		}

		var msg Message
		if err := json.Unmarshal(messageBytes, &msg); err != nil {
			log.Printf("Ошибка десериализации JSON: %v", err)
			continue
		}

		// Прокидываем сообщение в канал бродкаста комнаты
		c.Room.Broadcast <- msg
	}
}

// writePump качает сообщения из канала c.Send в вебсокет.
// Запускается в отдельной горутине для каждого соединения.
func (c *Client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.Conn.Close()
	}()

	for {
		select {
		case message, ok := <-c.Send:
			c.Conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				// Хаб закрыл канал
				c.Conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}

			// Отправляем JSON клиенту
			if err := c.Conn.WriteJSON(message); err != nil {
				log.Printf("Ошибка отправки JSON: %v", err)
				return
			}

		case <-ticker.C:
			// Периодический пинг для поддержания соединения активным
			c.Conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.Conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// Генерация случайного ID для комнаты
func generateRoomID() string {
	b := make([]byte, 4) // 4 байта дадут 8 символов в hex (например, a1b2c3d4)
	if _, err := rand.Read(b); err != nil {
		return "default-room"
	}
	return hex.EncodeToString(b)
}
