console.log("Watch Together: content.js загружен на", location.href);

let video = null;

function initSync(foundVideo) {
    video = foundVideo;
    console.log("Watch Together: плеер найден, синхронизация активна.");

    const pendingRemote = {pause: 0, play: 0, seeked: 0};

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        console.log("Watch Together: получена команда:", message);

        if (message.action === 'pause') {
            if (!video.paused) {
                pendingRemote.pause++;
                video.pause();
            }

        } else if (message.action === 'play') {
            if (video.paused) {
                pendingRemote.play++;
                video.play().catch(() => {
                    pendingRemote.play = Math.max(0, pendingRemote.play - 1);
                });
            }

        } else if (message.action === 'seek') {
            pendingRemote.seeked++;
            pendingRemote.pause++;
            video.currentTime = message.time;
        }

        sendResponse({ok: true});
    });

    video.addEventListener('pause', () => {
        console.log("Watch Together: pause, pending:", {...pendingRemote});
        if (pendingRemote.pause > 0) {
            pendingRemote.pause--;
            return;
        }
        chrome.runtime.sendMessage({action: 'video_event', type: 'pause'});
    });

    video.addEventListener('play', () => {
        console.log("Watch Together: play, pending:", {...pendingRemote});
        if (pendingRemote.play > 0) {
            pendingRemote.play--;
            return;
        }
        chrome.runtime.sendMessage({action: 'video_event', type: 'play'});
    });

    video.addEventListener('seeked', () => {
        console.log("Watch Together: seeked, pending:", {...pendingRemote});
        if (pendingRemote.seeked > 0) {
            pendingRemote.seeked--;
            return;
        }
        chrome.runtime.sendMessage({action: 'video_event', type: 'seek', time: video.currentTime});
    });
}

// Глубокий поиск <video> включая Shadow DOM
function findVideoDeep(root = document) {
    const video = root.querySelector('video');
    if (video) return video;

    for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) {
            const found = findVideoDeep(el.shadowRoot);
            if (found) return found;
        }
    }
    return null;
}

// Ждём появления плеера
const checkVideoExist = setInterval(() => {
    const found = findVideoDeep();
    if (found) {
        clearInterval(checkVideoExist);
        console.log("Watch Together: плеер найден, инициализирую...");
        initSync(found);
    }
}, 1000);