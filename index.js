console.log('🐾 Starting...');

import { Worker } from 'worker_threads';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync, unlinkSync, watchFile, unwatchFile } from 'fs';
import readline from 'readline';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sessionLock = join(__dirname, 'sessions', 'auth.db.lock');
const rl = readline.createInterface(process.stdin, process.stdout);

let worker = null;
let running = false;
let restartTimer = null;
let restarting = false;
let intentionalStops = new WeakSet();

function clearOrphanedLock() {
	try {
		const owner = JSON.parse(readFileSync(sessionLock, 'utf8'));
		if (owner?.pid === process.pid) unlinkSync(sessionLock);
	} catch {}
}

async function stopWorker() {
	const current = worker;
	if (!current) return;
	worker = null;
	running = false;

	await new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(finish, 5000);
		current.once('exit', finish);
		try {
			current.postMessage('shutdown');
		} catch {
			finish();
		}
	});

	try {
		await current.terminate();
	} catch {}
	clearOrphanedLock();
}

async function start(file) {
	if (running) return;
	running = true;
	const full = join(__dirname, file);
	clearOrphanedLock();

	if (restartTimer) {
		clearTimeout(restartTimer);
		restartTimer = null;
	}

	const current = new Worker(full);
	worker = current;

	current.on('message', (msg) => {
		console.log('[MESSAGE]', msg);
		if (msg === 'restart' || msg === 'reset') void restart();
	});

	current.on('exit', (code) => {
		console.log('❗ Worker exited with code', code);
		if (worker === current) running = false;
		if (intentionalStops.has(current)) {
			intentionalStops.delete(current);
			return;
		}
		if (code !== 0) {
			restartTimer = setTimeout(
				() => {
					console.log('⏳ Auto restart...');
					restartTimer = null;
					void restart();
				},
				30 * 60 * 1000
			);
			restartTimer.unref?.();
		}
		watchFile(full, () => {
			unwatchFile(full);
			console.log('♻️ File updated → Restarting...');
			void restart();
		});
	});

	if (!rl.listenerCount('line')) {
		rl.on('line', (line) => {
			const cmd = line.trim().toLowerCase();
			if (!cmd) return;

			if (cmd === 'exit') {
				console.log('⛔ Exiting...');
				void (async () => {
					await stopWorker();
					process.exit(0);
				})();
			}
			if (cmd === 'restart' || cmd === 'reset') {
				console.log('🍃Restart...');
				void restart();
			}

			worker?.postMessage(cmd);
		});
	}
}

async function restart() {
	if (restarting) return;
	restarting = true;
	try {
		const current = worker;
		if (current) intentionalStops.add(current);
		await stopWorker();
		if (worker) running = false;
	} finally {
		restarting = false;
	}
	void start('main.js');
}

let exiting = false;
async function exitGracefully(code = 0) {
	if (exiting) return;
	exiting = true;
	running = false;
	if (restartTimer) {
		clearTimeout(restartTimer);
		restartTimer = null;
	}
	await stopWorker();
	process.exit(code);
}

process.on('SIGINT', () => void exitGracefully(0));
process.on('SIGTERM', () => void exitGracefully(0));

void start('main.js');
