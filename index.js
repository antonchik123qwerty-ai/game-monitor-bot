const https = require('https');

// ==========================================
// НАСТРОЙКИ — ЗАМЕНИ ПЕРЕД ЗАПУСКОМ
// ==========================================
const TOKEN = 'ТВОЙ_ТОКЕН_СЮДА';
const CHANNEL_ID = '@skorki_na_igry'; // юзернейм канала
const ADMIN_ID = '7667742555';        // твой Telegram ID

// ==========================================
// БАЗА ДАННЫХ (в памяти, для старта хватит)
// ==========================================
let users = {};       // { userId: { premium: bool, watchlist: [], joined: Date } }
let lastUpdateId = 0;
let menuMessages = {}; // { userId: messageId }

const STORES = { "1": "Steam 🚂", "11": "Epic 🛒", "7": "GOG 💜" };
const THRESHOLDS = [10, 30, 50, 70];

// ==========================================
// УТИЛИТЫ
// ==========================================
function getUser(id) {
    if (!users[id]) {
        users[id] = {
            premium: id == ADMIN_ID, // админ всегда премиум
            store: "1",
            threshold: 30,
            watchlist: [],
            freeSearches: 3, // бесплатных поисков в день
            lastReset: new Date().toDateString()
        };
    }
    // Сброс бесплатных поисков каждый день
    if (users[id].lastReset !== new Date().toDateString()) {
        users[id].freeSearches = 3;
        users[id].lastReset = new Date().toDateString();
    }
    return users[id];
}

function log(text) {
    console.log(`[${new Date().toLocaleTimeString()}] ${text}`);
}

// ==========================================
// TELEGRAM API
// ==========================================
function tgRequest(method, body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const options = {
            hostname: 'api.telegram.org',
            path: `/bot${TOKEN}/${method}`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        };
        const req = https.request(options, res => {
            let raw = '';
            res.on('data', d => raw += d);
            res.on('end', () => {
                try { resolve(JSON.parse(raw)); } catch { resolve({}); }
            });
        });
        req.on('error', reject);
        req.write(data);
        req.end();
    });
}

function sendMsg(chatId, text, extra = {}) {
    return tgRequest('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...extra });
}

function editMsg(chatId, msgId, text, extra = {}) {
    return tgRequest('editMessageText', { chat_id: chatId, message_id: msgId, text, parse_mode: 'HTML', ...extra });
}

function editKeyboard(chatId, msgId, keyboard) {
    return tgRequest('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: keyboard });
}

function answerCallback(id, text = '') {
    return tgRequest('answerCallbackQuery', { callback_query_id: id, text });
}

// ==========================================
// КЛАВИАТУРЫ
// ==========================================
function mainKeyboard(user) {
    return {
        inline_keyboard: [
            [
                { text: user.store === "1" ? "🟢 Steam" : "Steam", callback_data: "store_1" },
                { text: user.store === "11" ? "🟢 Epic" : "Epic", callback_data: "store_11" },
                { text: user.store === "7" ? "🟢 GOG" : "GOG", callback_data: "store_7" }
            ],
            [
                { text: `🔔 Мин. скидка: ${user.threshold}%`, callback_data: "thresh" },
                { text: `📋 Слежка (${user.watchlist.length})`, callback_data: "list" }
            ],
            [
                { text: user.premium ? "💎 PREMIUM активен" : "⭐ Купить PREMIUM", callback_data: "premium" }
            ]
        ]
    };
}

// ==========================================
// CHEAPSHARK API
// ==========================================
function searchGame(title, storeId) {
    return new Promise((resolve) => {
        const path = `/api/1.0/deals?title=${encodeURIComponent(title)}&storeID=${storeId}&limit=1`;
        https.get(`https://www.cheapshark.com${path}`, res => {
            let raw = '';
            res.on('data', d => raw += d);
            res.on('end', () => {
                try { resolve(JSON.parse(raw)); } catch { resolve([]); }
            });
        }).on('error', () => resolve([]));
    });
}

// ==========================================
// КОМАНДЫ
// ==========================================
async function handleStart(chatId, userId) {
    const user = getUser(userId);
    const text = `🎮 <b>Добро пожаловать в Game Monitor!</b>

Я слежу за скидками на игры в Steam, Epic и GOG.

<b>Что умею:</b>
• Напиши название игры — найду цену
• Добавь в список слежки — пришлю когда будет скидка
• Бесплатно: 3 поиска в день
• PREMIUM: безлимит + авто-уведомления

📢 Канал со скидками: ${CHANNEL_ID}

Выбери магазин и пиши название игры 👇`;

    const msg = await sendMsg(chatId, text, { reply_markup: mainKeyboard(user) });
    if (msg.ok) menuMessages[userId] = msg.result.message_id;
}

async function handleHelp(chatId) {
    await sendMsg(chatId, `📖 <b>Помощь</b>

/start — главное меню
/list — список слежки
/add [игра] — добавить в слежку
/remove [игра] — убрать из слежки
/premium — информация о подписке

<b>Просто напиши название игры</b> — найду цену!`);
}

async function handleList(chatId, userId) {
    const user = getUser(userId);
    if (user.watchlist.length === 0) {
        await sendMsg(chatId, '📋 Список слежки пуст.\n\nДобавь игру командой /add [название]');
        return;
    }
    const list = user.watchlist.map((g, i) =>
        `${i+1}. <b>${g.title}</b>${g.lastSale > 0 ? ` — сейчас <b>-${g.lastSale}%</b> ($${g.lastPrice})` : ''}`
    ).join('\n');
    await sendMsg(chatId, `📋 <b>Список слежки (${user.watchlist.length}):</b>\n\n${list}\n\nМин. скидка для уведомления: <b>${user.threshold}%</b>`);
}

async function handleAddGame(chatId, userId, title) {
    const user = getUser(userId);
    if (!user.premium && user.watchlist.length >= 3) {
        await sendMsg(chatId, '⭐ В бесплатной версии можно отслеживать только 3 игры.\n\nКупи PREMIUM для безлимита!');
        return;
    }
    if (user.watchlist.find(g => g.title.toLowerCase() === title.toLowerCase())) {
        await sendMsg(chatId, `⚠️ <b>${title}</b> уже в списке слежки!`);
        return;
    }
    user.watchlist.push({ title, lastPrice: null, lastSale: 0 });
    await sendMsg(chatId, `✅ <b>${title}</b> добавлена в список слежки!\n\nПришлю уведомление когда скидка будет от ${user.threshold}%.`);
    log(`Юзер ${userId} добавил: ${title}`);
}

async function handleSearch(chatId, userId, title) {
    const user = getUser(userId);

    // Проверка лимита
    if (!user.premium && user.freeSearches <= 0) {
        await sendMsg(chatId, `⏳ Бесплатный лимит на сегодня исчерпан (3 поиска).\n\n⭐ Купи PREMIUM для безлимита!\n\nЛимит сбросится завтра.`);
        return;
    }

    await sendMsg(chatId, `🔍 Ищу <b>${title}</b> в ${STORES[user.store]}...`);

    const data = await searchGame(title, user.store);
    if (!user.premium) user.freeSearches--;

    if (data && data.length > 0) {
        const g = data[0];
        const sale = Math.round(parseFloat(g.savings));
        let text = `🎮 <b>${g.title}</b>\n🏪 ${STORES[user.store]}\n\n`;
        if (sale > 0) {
            text += `🔥 Скидка: <b>-${sale}%</b>\n💰 <b>$${g.salePrice}</b> <strike>($${g.normalPrice})</strike>`;
        } else {
            text += `💰 Цена: <b>$${g.normalPrice}</b>\n(скидок сейчас нет)`;
        }
        if (!user.premium) text += `\n\n<i>Осталось бесплатных поисков: ${user.freeSearches}</i>`;
        await sendMsg(chatId, text);
        log(`Поиск: "${g.title}" для ${userId}`);
    } else {
        await sendMsg(chatId, `❌ Игра "<b>${title}</b>" не найдена в ${STORES[user.store]}.`);
    }
}

async function handlePremium(chatId, userId) {
    const user = getUser(userId);
    if (user.premium) {
        await sendMsg(chatId, `💎 <b>У тебя уже есть PREMIUM!</b>\n\n✅ Безлимитный поиск\n✅ Авто-уведомления о скидках\n✅ До 50 игр в списке слежки`);
    } else {
        await sendMsg(chatId, `⭐ <b>PREMIUM подписка</b>

<b>Бесплатно:</b>
• 3 поиска в день
• До 3 игр в слежке

<b>PREMIUM — 99₽/месяц:</b>
• ♾ Безлимитный поиск
• 📋 До 50 игр в слежке
• 🔔 Авто-уведомления о скидках
• ⚡ Проверка каждые 30 минут

Для оплаты напиши: @monitor_dlya_sen_bot`);
    }
}

// ==========================================
// CALLBACK КНОПКИ
// ==========================================
async function handleCallback(query) {
    const userId = String(query.from.id);
    const chatId = query.message.chat.id;
    const msgId = query.message.message_id;
    const data = query.data;
    const user = getUser(userId);

    await answerCallback(query.id);

    if (data === 'store_1') { user.store = "1"; }
    else if (data === 'store_11') { user.store = "11"; }
    else if (data === 'store_7') { user.store = "7"; }
    else if (data === 'thresh') {
        const next = THRESHOLDS[(THRESHOLDS.indexOf(user.threshold) + 1) % THRESHOLDS.length];
        user.threshold = next;
    }
    else if (data === 'list') { await handleList(chatId, userId); return; }
    else if (data === 'premium') { await handlePremium(chatId, userId); return; }

    // Обновляем кнопки
    await editKeyboard(chatId, msgId, mainKeyboard(user));
    log(`Кнопка ${data} от ${userId}`);
}

// ==========================================
// АВТО-СЛЕЖКА ЗА СКИДКАМИ
// ==========================================
async function checkAllWatchlists() {
    for (const userId in users) {
        const user = users[userId];
        if (!user.premium || user.watchlist.length === 0) continue;

        for (let i = 0; i < user.watchlist.length; i++) {
            const game = user.watchlist[i];
            const data = await searchGame(game.title, user.store);

            if (data && data.length > 0) {
                const g = data[0];
                const sale = Math.round(parseFloat(g.savings));
                const price = g.salePrice;

                if (sale >= user.threshold && price !== game.lastPrice) {
                    user.watchlist[i].lastPrice = price;
                    user.watchlist[i].lastSale = sale;

                    const msg = `🚨 <b>СКИДКА!</b>\n\n🎮 ${g.title}\n🔥 <b>-${sale}%</b>\n💰 <b>$${price}</b> <strike>($${g.normalPrice})</strike>\n🏪 ${STORES[user.store]}`;
                    await sendMsg(userId, msg);
                    log(`Уведомление о скидке: ${g.title} для ${userId}`);

                    // Постим в канал
                    await sendMsg(CHANNEL_ID, msg).catch(() => {});
                }
            }

            // Пауза чтобы не спамить API
            await new Promise(r => setTimeout(r, 500));
        }
    }
}

// ==========================================
// ПОЛЛИНГ
// ==========================================
async function poll() {
    try {
        const res = await tgRequest('getUpdates', { offset: lastUpdateId + 1, timeout: 20 });
        if (!res.ok || !res.result) return;

        for (const upd of res.result) {
            lastUpdateId = upd.update_id;

            if (upd.callback_query) {
                await handleCallback(upd.callback_query);
                continue;
            }

            if (!upd.message || !upd.message.text) continue;

            const msg = upd.message;
            const chatId = msg.chat.id;
            const userId = String(msg.from.id);
            const text = msg.text.trim();

            log(`Сообщение от ${userId}: ${text}`);

            if (text === '/start') await handleStart(chatId, userId);
            else if (text === '/help') await handleHelp(chatId);
            else if (text === '/list') await handleList(chatId, userId);
            else if (text === '/premium') await handlePremium(chatId, userId);
            else if (text.startsWith('/add ')) await handleAddGame(chatId, userId, text.slice(5).trim());
            else if (text.startsWith('/remove ')) {
                const user = getUser(userId);
                const title = text.slice(8).trim().toLowerCase();
                const before = user.watchlist.length;
                user.watchlist = user.watchlist.filter(g => g.title.toLowerCase() !== title);
                if (user.watchlist.length < before) await sendMsg(chatId, `✅ Убрано из слежки.`);
                else await sendMsg(chatId, `⚠️ Игра не найдена в списке.`);
            }
            else if (!text.startsWith('/')) await handleSearch(chatId, userId, text);
        }
    } catch (e) {
        log(`Ошибка поллинга: ${e.message}`);
    }

    // Следующий цикл
    setTimeout(poll, 1000);
}

// ==========================================
// СТАРТ
// ==========================================
log('🚀 Game Monitor Bot запускается...');
poll();

// Проверка скидок каждые 30 минут
setInterval(checkAllWatchlists, 30 * 60 * 1000);
log('✅ Бот работает! Авто-слежка каждые 30 минут.');
