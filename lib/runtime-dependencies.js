'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');

const GST_ELEMENTS = Object.freeze([
	'webrtcbin',
	'nicesrc',
	'nicesink',
	'dtlssrtpenc',
	'dtlssrtpdec',
	'srtpenc',
	'srtpdec',
	'queue',
	'capsfilter',
	'fakesink',
	'rtph264depay',
	'h264parse',
	'hlssink2',
	'mpegtsmux',
]);

const PYTHON_PROBE = `
import json
import sys

result = {
    "pythonVersion": ".".join(
        str(x) for x in sys.version_info[:3]
    ),
    "pygobject": False,
    "gstreamer": False,
    "gstreamerVersion": None,
    "elements": {}
}

try:
    import gi
    result["pygobject"] = True

    gi.require_version("Gst", "1.0")
    gi.require_version("GstWebRTC", "1.0")
    gi.require_version("GstSdp", "1.0")

    from gi.repository import Gst, GstWebRTC, GstSdp

    Gst.init(None)

    result["gstreamer"] = True
    result["gstreamerVersion"] = Gst.version_string()

    for name in json.loads(sys.argv[1]):
        result["elements"][name] = (
            Gst.ElementFactory.find(name) is not None
        )

except Exception:
    pass

print(json.dumps(result))
`;

function runCommand(command, args) {
	return new Promise(resolve => {
		execFile(
			command,
			args,
			{
				// npm may replace the adapter directory while this process is running.
				// These probes need no files relative to the adapter or current directory.
				cwd: path.dirname(process.execPath),
				timeout: 10000,
				maxBuffer: 128 * 1024,
				windowsHide: true,
				shell: false,
			},
			(error, stdout) => {
				if (error) {
					resolve({
						ok: false,
						stdout: '',
						reason: error.code === 'ENOENT' ? 'not_found' : error.killed ? 'timeout' : 'execution_failed',
					});

					return;
				}

				resolve({
					ok: true,
					stdout: String(stdout || ''),
					reason: null,
				});
			},
		);
	});
}

async function safeRun(run, command, args) {
	try {
		const result = await run(command, args);

		if (!result || typeof result.ok !== 'boolean') {
			throw new Error('INVALID_PROBE_RESULT');
		}

		return result;
	} catch {
		return {
			ok: false,
			stdout: '',
			reason: 'execution_failed',
		};
	}
}

function safeVersion(value, pattern) {
	if (typeof value !== 'string') {
		return null;
	}

	const match = value.match(pattern);

	return match ? match[1] : null;
}

/**
 * Checks the availability of runtime media and processing dependencies.
 *
 * @param options Internal dependency probe configuration.
 */
async function checkRuntimeDependencies(options = {}) {
	const run = options.run || runCommand;

	const [python, gst, ffmpeg, ffprobe] = await Promise.all([
		safeRun(run, 'python3', ['--version']),

		safeRun(run, 'python3', ['-B', '-c', PYTHON_PROBE, JSON.stringify(GST_ELEMENTS)]),

		safeRun(run, 'ffmpeg', ['-version']),

		safeRun(run, 'ffprobe', ['-version']),
	]);

	let data = null;

	if (gst.ok) {
		try {
			const parsed = JSON.parse(gst.stdout);

			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				data = parsed;
			}
		} catch {
			// Invalid probe output is intentionally ignored.
		}
	}

	const elements = {};

	for (const name of GST_ELEMENTS) {
		elements[name] = data?.gstreamer === true && data?.elements?.[name] === true;
	}

	const missingGstElements = GST_ELEMENTS.filter(name => !elements[name]);

	const pythonAvailable = python.ok;

	const pygobjectAvailable = pythonAvailable && data?.pygobject === true;

	const gstreamerAvailable = pygobjectAvailable && data?.gstreamer === true;

	const missing = [];

	if (!pythonAvailable) {
		missing.push('python3');
	}

	if (!pygobjectAvailable) {
		missing.push('python3-gi');
	}

	if (!gstreamerAvailable) {
		missing.push('gstreamer-python');
	}

	for (const name of missingGstElements) {
		missing.push(`gst:${name}`);
	}

	const dunlinReady = pythonAvailable && pygobjectAvailable && gstreamerAvailable && missingGstElements.length === 0;

	return {
		python: {
			available: pythonAvailable,
			version: safeVersion(data?.pythonVersion || python.stdout, /(?:Python\s+)?([0-9]+\.[0-9]+\.[0-9]+)/),
		},
		pygobject: {
			available: pygobjectAvailable,
		},
		gstreamer: {
			available: gstreamerAvailable,
			version: safeVersion(data?.gstreamerVersion, /GStreamer\s+([0-9]+\.[0-9]+\.[0-9]+)/),
			elements,
			missingElements: missingGstElements,
		},
		ffmpeg: {
			available: ffmpeg.ok,
			version: safeVersion(ffmpeg.stdout, /ffmpeg version ([A-Za-z0-9.+:~_-]+)/),
		},
		ffprobe: {
			available: ffprobe.ok,
			version: safeVersion(ffprobe.stdout, /ffprobe version ([A-Za-z0-9.+:~_-]+)/),
		},
		dunlinReady,
		missingDunlinDependencies: missing,
		ffmpegAvailable: ffmpeg.ok,
		ffprobeAvailable: ffprobe.ok,
	};
}

module.exports = {
	GST_ELEMENTS,
	checkRuntimeDependencies,
};
