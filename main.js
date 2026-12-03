import './lib/globals.js';
import './config.js';
import { createRequire } from 'module';
import path, { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

global.__filename = function filename(pathURL = import.meta.url, rmPrefix = process.platform !== 'win32') {
	if (rmPrefix) return /file:\/\/\//.test(pathURL) ? fileURLToPath(pathURL) : pathURL;
	return pathToFileURL(pathURL).toString();
};

global.__dirname = function dirname(pathURL) {
	return path.dirname(global.__filename(pathURL, true));
};

global.__require = function require(dir = import.meta.url) {
	return createRequire(dir);
};

import fs from 'fs';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { format } from 'util';
import { parentPort } from 'worker_threads';
import chalk from 'chalk';
import pino from 'pino';
import syntaxerror from 'syntax-error';
import Database from 'better-sqlite3';
import { makeWASocket, protoType, serialize } from './lib/simple.js';
import useSQLite from './lib/useSQLite.js';

const { Browsers, DisconnectReason, fetchLatestWaWebVersion, makeCacheableSignalKeyStore } = global.baileys;

protoType();
serialize();

const __dirname = global.__dirname(import.meta.url);
const sessionDir = path.resolve('./sessions');

global.prefix = new RegExp('^[' + '‎xzXZ/!#$%+£¢€¥^°=¶∆×÷π√✓©®:;?&.\\-'.replace(/[|\\{}[\]()^$+*?.-]/g, '\\$&') + ']');

global.db = {
	sqlite: null,
	data: null,
};

global.loadDatabase = function () {
	if (!global.db.sqlite) {
		const dbFile = path.resolve('./data/database.db');
		fs.mkdirSync(path.dirname(dbFile), { recursive: true });
		global.db.sqlite = new Database(dbFile);
		global.db.sqlite.pragma('journal_mode = WAL');
		global.db.sqlite.pragma('synchronous = NORMAL');
		global.db.sqlite.pragma('wal_autocheckpoint = 1000');
		global.db.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS database (
        id INTEGER PRIMARY KEY,
        data TEXT
      )
    `);
	}

	if (global.db.data !== null) return;

	global.db.data = {
		users: {},
		chats: {},
		stats: {},
		msgs: {},
		sticker: {},
		settings: {},
	};

	const row = global.db.sqlite.prepare('SELECT data FROM database WHERE id = 1').get();
	if (row?.data) {
		try {
			Object.assign(global.db.data, JSON.parse(row.data));
		} catch {
			console.error('[DB] JSON rusak, reset database');
		}
	} else {
		global.db.sqlite.prepare('INSERT OR IGNORE INTO database (id, data) VALUES (1, ?)').run(JSON.stringify(global.db.data));
	}
};

loadDatabase();

const logger = pino({ level: 'silent' });

let auth = await useSQLite('sessions');

let version;
try {
	const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 5000).unref?.());
	const latest = await Promise.race([fetchLatestWaWebVersion(), timeout]);
	if (latest?.version) version = latest.version;
} catch (error) {
	console.warn(chalk.yellow('[WA] Gagal mengambil versi WhatsApp Web terbaru, memakai versi bawaan library.'));
}

global.conn = null;

parentPort?.on('message', (message) => {
	if (message === 'shutdown' || message === 'exit') void shutdown('parent request');
});

let handler = await import('./handler.js');
let isInit = true;
let recreateTimer = null;
let reconnectAttempts = 0;
let pairingInFlight = false;
let placeholderWarned = false;
let shuttingDown = false;
let shutdownPromise = null;
let closingSocket = null;

function buildConnectionOptions() {
	return {
		auth: {
			creds: auth.state.creds,
			keys: makeCacheableSignalKeyStore(auth.state.keys, logger),
			acquireSessionLock: auth.state.acquireSessionLock,
		},
		...(version ? { version } : {}),
		logger,
		browser: Browsers.ubuntu('Edge'),
		generateHighQualityLinkPreview: true,
		syncFullHistory: false,
		markOnlineOnConnect: true,
		connectTimeoutMs: 60000,
		keepAliveIntervalMs: 30000,
		retryRequestDelayMs: 250,
		maxMsgRetryCount: 5,
		cachedGroupMetadata: (jid) => global.conn?.chats?.[jid]?.metadata,
	};
}

function bindSocketEvents(sock) {
	sock.welcome = '✦━━━━━━[ *WELCOME* ]━━━━━━✦\n\n┏––––––━━━━━━━━•\n│⫹⫺ @subject\n┣━━━━━━━━┅┅┅\n│( 👋 Hallo @user)\n├[ *INTRO* ]—\n│ *Nama:* \n│ *Umur:* \n│ *Gender:*\n┗––––––━━┅┅┅\n\n––––––┅┅ *DESCRIPTION* ┅┅––––––\n@desc';
	sock.bye = '✦━━━━━━[ *GOOD BYE* ]━━━━━━✦\nSayonara *@user* 👋( ╹▽╹ )';
	sock.spromote = '@user sekarang admin!';
	sock.sdemote = '@user sekarang bukan admin!';
	sock.sDesc = 'Deskripsi telah diubah ke \n@desc';
	sock.sSubject = 'Judul grup telah diubah ke \n@subject';
	sock.sIcon = 'Icon grup telah diubah!';
	sock.sRevoke = 'Link group telah diubah ke \n@revoke';

	sock.handler = handler.handler.bind(sock);
	sock.participantsUpdate = handler.participantsUpdate.bind(sock);
	sock.groupsUpdate = handler.groupsUpdate.bind(sock);
	sock.onDelete = handler.deleteUpdate.bind(sock);
	sock.connectionUpdate = (update) => connectionUpdate(sock, update);
	sock.credsUpdate = () => auth.saveCreds();
	sock.callListener = async (calls) => {
		for (const call of calls) {
			const { id, from, status } = call;
			const settings = global.db.data.settings[sock.user?.jid];
			if (status === 'offer' && settings?.anticall) {
				await sock.rejectCall(id, from);
				console.log('Menolak panggilan dari', from);
			}
		}
	};

	sock.ev.on('call', sock.callListener);
	sock.ev.on('messages.upsert', sock.handler);
	sock.ev.on('group-participants.update', sock.participantsUpdate);
	sock.ev.on('groups.update', sock.groupsUpdate);
	sock.ev.on('message.delete', sock.onDelete);
	sock.ev.on('connection.update', sock.connectionUpdate);
	sock.ev.on('creds.update', sock.credsUpdate);
}

function removeSocketEvents(sock) {
	if (!sock?.ev) return;
	const off = (event, listener) => {
		if (typeof listener === 'function') sock.ev.off(event, listener);
	};
	off('call', sock.callListener);
	off('messages.upsert', sock.handler);
	off('group-participants.update', sock.participantsUpdate);
	off('groups.update', sock.groupsUpdate);
	off('message.delete', sock.onDelete);
	off('connection.update', sock.connectionUpdate);
	off('creds.update', sock.credsUpdate);
}

async function closeSocket(sock) {
	if (!sock || closingSocket === sock) return;
	closingSocket = sock;
	removeSocketEvents(sock);
	try {
		await sock.end(new Error('Intentional restart'));
	} catch {}
	if (closingSocket === sock) closingSocket = null;
}

async function createSocket() {
	if (shuttingDown) return null;
	const previousChats = global.conn?.chats;
	if (global.conn) {
		const old = global.conn;
		global.conn = null;
		await closeSocket(old);
	}

	const sock = makeWASocket(buildConnectionOptions(), { chats: previousChats });
	global.conn = sock;
	isInit = true;
	sock.isInit = true;
	bindSocketEvents(sock);

	const creds = sock.authState.creds;
	// Pairing progress (creds.me + creds.pairingCode/account) is persisted before
	// the restartRequired close, so a reconnect must resume it instead of asking
	// for a fresh code and invalidating the one already shown to the user.
	const pairingInProgress = Boolean(creds.me?.id && (creds.pairingCode || creds.account));
	if (!creds.registered && !pairingInProgress) {
		void requestPairing(sock);
	}

	return sock;
}

async function requestPairing(sock) {
	if (pairingInFlight || shuttingDown || !sock || global.conn !== sock) return;
	if (sock.authState.creds.registered) return;
	const creds = sock.authState.creds;
	if (creds.me?.id && (creds.pairingCode || creds.account)) return;
	if (!global.pairingNumber) {
		console.error(chalk.red('[PAIRING] global.pairingNumber belum diisi di config.js'));
		return;
	}

	pairingInFlight = true;
	try {
		await sock.waitForSocketOpen();
		if (shuttingDown || global.conn !== sock || sock.authState.creds.registered) return;

		const number = String(global.pairingNumber).replace(/\D/g, '');
		if (number === '62812345678') {
			if (!placeholderWarned) {
				placeholderWarned = true;
				console.warn(chalk.yellow('[PAIRING] Nomor di config.js masih nomor contoh. Ganti global.pairingNumber dengan nomor WhatsApp kamu, lalu restart bot.'));
			}
			return;
		}

		const code = await sock.requestPairingCode(number);
		const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
		console.log(chalk.black(chalk.bgGreen('Your Pairing Code : ')), chalk.black(chalk.white(formatted)));
	} catch (error) {
		const message = error?.message || String(error);
		console.error(chalk.red('[PAIRING]'), message);
		if (error?.output?.statusCode === DisconnectReason.loggedOut) {
			void resetAuthAndRestart('pairing rejected by server');
		}
	} finally {
		pairingInFlight = false;
	}
}

function scheduleReconnect(delayMs, reason) {
	if (shuttingDown || recreateTimer) return;
	const wait = Math.min(delayMs * Math.max(1, 2 ** reconnectAttempts), 60000);
	reconnectAttempts += 1;
	console.log(chalk.yellow(`[SOCKET] Menyambung ulang dalam ${Math.round(wait / 1000)} detik (${reason ?? 'unknown'}).`));
	recreateTimer = setTimeout(async () => {
		recreateTimer = null;
		try {
			await createSocket();
		} catch (error) {
			console.error(chalk.red('[SOCKET] Gagal menyambung ulang:'), error?.message || error);
			scheduleReconnect(3000, 'retry');
		}
	}, wait);
	recreateTimer.unref?.();
}

async function resetAuthAndRestart(reason) {
	if (shuttingDown) return;
	shuttingDown = true;
	console.error(chalk.red(`[AUTH] ${reason}. Menghapus sesi dan pairing ulang...`));

	if (recreateTimer) {
		clearTimeout(recreateTimer);
		recreateTimer = null;
	}
	const current = global.conn;
	global.conn = null;
	await closeSocket(current);
	try {
		await auth.close?.();
	} catch {}
	try {
		fs.rmSync(sessionDir, { recursive: true, force: true });
	} catch {}

	if (parentPort) {
		parentPort.postMessage('restart');
	} else {
		process.exit(1);
	}
}

async function connectionUpdate(sock, update) {
	const { connection, lastDisconnect, isOnline, receivedPendingNotifications } = update;

	if (connection === 'connecting') console.log(chalk.redBright('⚡ Mengaktifkan Bot, Mohon tunggu sebentar...'));

	if (connection === 'open') {
		sock.isInit = false;
		reconnectAttempts = 0;
		if (sock.user?.id && !sock.user.jid) sock.user.jid = sock.decodeJid(sock.user.id);
		console.log(chalk.green('✅ Tersambung'), sock.user?.jid ? chalk.gray(`(${sock.user.jid})`) : '');
	}

	if (isOnline === true) console.log(chalk.green('Status Aktif'));
	else if (isOnline === false) console.log(chalk.red('Status Mati'));

	if (receivedPendingNotifications) console.log(chalk.yellow('Menunggu Pesan Baru'));

	if (connection !== 'close') {
		if (!global.db.data) await global.loadDatabase();
		return;
	}

	if (shuttingDown || closingSocket === sock) return;

	const statusCode = lastDisconnect?.error?.output?.statusCode;

	if (statusCode === DisconnectReason.loggedOut) {
		await resetAuthAndRestart('Sesi logout');
		return;
	}
	if (statusCode === 403) {
		console.log(chalk.red('WhatsApp account banned :D'));
		process.exit(0);
	}
	if (statusCode === DisconnectReason.connectionReplaced || statusCode === 409) {
		console.log(chalk.red('Sesi dipakai instance lain. Hentikan instance lain lalu jalankan ulang bot.'));
		process.exit(0);
	}

	const delayMs = statusCode === DisconnectReason.restartRequired ? 1000 : 3000;
	scheduleReconnect(delayMs, statusCode);
}

async function shutdown(reason) {
	if (shutdownPromise) return shutdownPromise;
	shuttingDown = true;
	shutdownPromise = (async () => {
		console.log(chalk.yellow(`[SHUTDOWN] ${reason}.`));
		if (recreateTimer) {
			clearTimeout(recreateTimer);
			recreateTimer = null;
		}
		const current = global.conn;
		global.conn = null;
		await closeSocket(current);
		try {
			await auth.close?.();
		} catch {}
		closeDB();
		process.exit(0);
	})();
	return shutdownPromise;
}

global.reloadHandler = async function (restartConn = false) {
	try {
		const newHandler = await import('./handler.js?update=' + Date.now());
		if (Object.keys(newHandler || {}).length) handler = newHandler;
	} catch (error) {
		console.error(chalk.red('[HANDLER] Gagal memuat handler:'), error?.message || error);
	}

	if (restartConn && !shuttingDown) {
		try {
			await createSocket();
		} catch (error) {
			console.error(chalk.red('[SOCKET] Gagal membuat ulang socket:'), error?.message || error);
			scheduleReconnect(5000, 'reload');
		}
	}

	return true;
};

if (global.db) {
	setInterval(() => {
		if (global.db.data) {
			global.db.sqlite.prepare('UPDATE database SET data = ? WHERE id = 1').run(JSON.stringify(global.db.data));
		}
		if ((global.support || {}).find) {
			const folders = [tmpdir(), 'tmp'];
			folders.forEach((folder) => spawn('find', [folder, '-amin', '3', '-type', 'f', '-delete']));
		}
	}, 5000);
}

const pluginFolder = global.__dirname(join(__dirname, './plugins/index'));
const pluginFilter = (filename) => /\.js$/.test(filename);
global.plugins = {};

async function filesInit() {
	for (const filename of fs.readdirSync(pluginFolder).filter(pluginFilter)) {
		try {
			const file = global.__filename(join(pluginFolder, filename));
			const module = await import(file);
			global.plugins[filename] = module.default || module;
		} catch (e) {
			global.conn?.logger?.error?.('❌ Failed to load plugins ' + filename + ': ' + e);
			delete global.plugins[filename];
		}
	}
}

filesInit()
	.then(() => console.log('Successfully Loaded ' + Object.keys(global.plugins).length + ' Plugins'))
	.catch(console.error);

global.reload = async (_ev, filename) => {
	if (!pluginFilter(filename)) return;

	const dir = global.__filename(join(pluginFolder, filename), true);

	if (filename in global.plugins) {
		if (fs.existsSync(dir)) {
			global.conn?.logger?.info?.("re - require plugin '" + filename + "'");
		} else {
			global.conn?.logger?.warn?.("deleted plugin '" + filename + "'");
			return delete global.plugins[filename];
		}
	} else {
		global.conn?.logger?.info?.("requiring new plugin '" + filename + "'");
	}

	const err = syntaxerror(fs.readFileSync(dir), filename, {
		sourceType: 'module',
		allowAwaitOutsideFunction: true,
	});

	if (err) {
		global.conn?.logger?.error?.("syntax error while loading '" + filename + "'\n" + format(err));
		return;
	}

	try {
		const module = await import(global.__filename(dir) + '?update=' + Date.now());
		global.plugins[filename] = module.default || module;
	} catch (e) {
		global.conn?.logger?.error?.("error require plugin '" + filename + '\n' + format(e) + "'");
	} finally {
		global.plugins = Object.fromEntries(Object.entries(global.plugins).sort(([a], [b]) => a.localeCompare(b)));
	}
};

Object.freeze(global.reload);
fs.watch(pluginFolder, global.reload);

try {
	await createSocket();
} catch (error) {
	console.error(chalk.red('[SOCKET] Tidak bisa memulai koneksi:'), error?.message || error);
	await resetAuthAndRestart('Auth state tidak bisa dipakai');
}

await global.reloadHandler();

async function _quickTest() {
	const results = await Promise.all(
		[
			spawn('ffmpeg'),
			spawn('ffprobe'),
			spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-filter_complex', 'color', '-frames:v', '1', '-f', 'webp', '-']),
			spawn('convert'),
			spawn('magick'),
			spawn('gm'),
			spawn('find', ['--version']),
		].map((child) => {
			return Promise.race([
				new Promise((resolve) => {
					child.on('close', (code) => resolve(code !== 127));
				}),
				new Promise((resolve) => {
					child.on('error', () => resolve(false));
				}),
			]);
		})
	);

	const [ffmpeg, ffprobe, ffmpegWebp, convert, magick, gm, find] = results;
	const support = (global.support = { ffmpeg, ffprobe, ffmpegWebp, convert, magick, gm, find });
	Object.freeze(global.support);

	if (!support.ffmpeg) global.conn?.logger?.warn?.('Please install ffmpeg for sending videos (apt install ffmpeg)');
	if (support.ffmpeg && !support.ffmpegWebp) global.conn?.logger?.warn?.('Stickers may not animated without libwebp on ffmpeg (--enable-ibwebp while compiling ffmpeg)');
	if (!support.convert && !support.magick && !support.gm) global.conn?.logger?.warn?.('Stickers may not work without imagemagick if libwebp on ffmpeg doesnt isntalled (apt install imagemagick)');
}

_quickTest()
	.then(() => global.conn?.logger?.info?.('☑️ Quick Test Done'))
	.catch(console.error);

function closeDB() {
	try {
		global.db.sqlite?.close();
		console.log('Database closed');
	} catch (e) {
		console.error(e);
	}
}

process.on('uncaughtException', console.error);
process.on('unhandledRejection', console.error);
process.on('exit', closeDB);
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
