'use strict';

const { env } = require('node:process');

// Pass only runtime paths and media settings to child processes. In particular,
// do not inherit Node startup options, credentials or a previous session.
const runtimeKeys = new Set([
	'PATH',
	'HOME',
	'USERPROFILE',
	'SYSTEMROOT',
	'WINDIR',
	'COMSPEC',
	'PATHEXT',
	'TEMP',
	'TMP',
	'TMPDIR',
	'LANG',
	'LC_ALL',
	'LC_CTYPE',
	'TZ',
	'XDG_CACHE_HOME',
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'XDG_DATA_DIRS',
	'XDG_RUNTIME_DIR',
	'LD_LIBRARY_PATH',
	'DYLD_LIBRARY_PATH',
	'GI_TYPELIB_PATH',
	'PYTHONPATH',
	'GST_PLUGIN_PATH',
	'GST_PLUGIN_PATH_1_0',
	'GST_PLUGIN_SYSTEM_PATH',
	'GST_PLUGIN_SYSTEM_PATH_1_0',
	'GST_PLUGIN_SCANNER',
	'GST_REGISTRY',
	'SSL_CERT_FILE',
	'SSL_CERT_DIR',
	'NODE_EXTRA_CA_CERTS',
]);

const immiKeys = new Set([
	'IMMI_RUNTIME_SECONDS',
	'IMMI_KEEPALIVE_SECONDS',
	'IMMI_DEBUG',
	'IMMI_CLIENT_ID_OVERRIDE',
	'IMMI_FFMPEG_LOGLEVEL',
	'IMMI_HLS_TIME',
	'IMMI_HLS_LIST_SIZE',
	'IMMI_HLS_FLAGS',
	'IMMI_INITIAL_KEEPALIVE_DELAY_MS',
]);

/**
 * Build a fresh worker environment before adding per-session settings.
 *
 * @param {'immi'|'dunlin'} kind Worker type.
 * @param {NodeJS.ProcessEnv} source Parent environment.
 */
function workerEnvironment(kind, source = env) {
	return Object.fromEntries(
		Object.entries(source).filter(([key]) => {
			const name = process.platform === 'win32' ? key.toUpperCase() : key;
			return runtimeKeys.has(name) || (kind === 'immi' && immiKeys.has(name));
		}),
	);
}

module.exports = { workerEnvironment };
