'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.join(__dirname, '..');

function read(name) {
	return fs.readFileSync(path.join(root, name), 'utf8');
}

function parse(name) {
	return ts.createSourceFile(
		name,
		read(name),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.JS,
	);
}

const main = read('main.js');

const metadata = JSON.parse(read('package.json'));
const ioMetadata = JSON.parse(read('io-package.json'));

const legacyFile = 'lib/blink-video-url-server.json';
const extensionFile = 'lib/blink-web-extension.js';

const foreignWritePattern =
	/^(?:set|extend|del)ForeignObject(?:NotExists)?(?:Async)?$/;

function javascriptFiles(directory) {
	/** @type {string[]} */
	const files = [];

	for (const entry of fs.readdirSync(
		path.join(root, directory),
		{ withFileTypes: true },
	)) {
		const name = path.posix.join(directory, entry.name);

		if (entry.isSymbolicLink() || entry.name === 'vendor') {
			continue;
		}

		if (entry.isDirectory()) {
			files.push(...javascriptFiles(name));
		} else if (entry.isFile() && name.endsWith('.js')) {
			files.push(name);
		}
	}

	return files;
}

/**
 * Collect direct foreign-object write call sites.
 *
 * @param {string} name JavaScript source filename.
 */
function collectForeignWrites(name) {
	const tree = parse(name);

	/** @type {{file: string, method: string, target: string}[]} */
	const writes = [];

	function visit(node) {
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			let method = '';

			if (ts.isPropertyAccessExpression(callee)) {
				method = callee.name.text;
			} else if (
				ts.isElementAccessExpression(callee) &&
				ts.isStringLiteral(callee.argumentExpression)
			) {
				method = callee.argumentExpression.text;
			}

			if (foreignWritePattern.test(method)) {
				const target = node.arguments[0];

				writes.push({
					file: name,
					method,
					target: target ? target.getText(tree) : '',
				});
			}
		}

		ts.forEachChild(node, visit);
	}

	visit(tree);
	return writes;
}

/**
 * Verify the explicit legacy port rejection.
 *
 * @param {string} filename TLS policy filename.
 */
function assertLegacyPortRejected(filename) {
	const source = read(filename);

	assert.match(
		source,
		/if\s*\(\s*!Number\.isInteger\(port\)\s*\|\|\s*port\s*<\s*1\s*\|\|\s*port\s*>\s*65535\s*\|\|\s*port\s*===\s*8085\s*\)\s*\{\s*throw new Error\(['"]RELAY_PORT_NOT_ALLOWED['"]\)/,
	);

	assert.match(
		source,
		/\brejectUnauthorized\s*:\s*true\b/,
	);
}

describe('Blink legacy grid isolation', function () {
	it('does not contain the historical automatic grid installer', function () {
		assert.doesNotMatch(
			main,
			/\binstallBlinkVideoUrlServerScript\b/,
		);

		assert.doesNotMatch(
			main,
			/script\.js\.common\.blink-video-url-server/,
		);
	});

	it('does not invoke legacy grid installation during startup', function () {
		const tree = parse('main.js');

		/** @type {string[]} */
		const readyMethods = [];

		function visit(node) {
			if (
				ts.isMethodDeclaration(node) &&
				node.name.getText(tree) === 'onReady'
			) {
				readyMethods.push(node.getText(tree));
			}

			ts.forEachChild(node, visit);
		}

		visit(tree);

		assert.equal(readyMethods.length, 1);

		const ready = readyMethods[0];

		assert.doesNotMatch(
			ready,
			/installBlinkVideoUrlServerScript|blink-video-url-server|script\.js\.common/,
		);

		assert.match(
			ready,
			/this\.ensureRootObjects\s*\(/,
		);

		assert.match(
			ready,
			/this\.connectAndPollWithSessionRecovery\s*\(/,
		);
	});

	it('restricts direct foreign object writes to its own instance configuration', function () {
		const files = [
			'main.js',
			...javascriptFiles('lib'),
		];

		const writes = files.flatMap(collectForeignWrites);

		assert.equal(writes.length, 3);

		const mainWrites = writes.filter(
			write => write.file === 'main.js',
		);

		const resetWrites = writes.filter(
			write => write.file === 'lib/instance-auth-cache-migration.js',
		);

		assert.equal(mainWrites.length, 2);
		assert.equal(resetWrites.length, 1);

		for (const write of mainWrites) {
			assert.equal(
				write.method,
				'extendForeignObjectAsync',
			);

			assert.equal(
				write.target,
				'`system.adapter.${this.namespace}`',
			);
		}

		for (const write of resetWrites) {
			assert.equal(
				write.method,
				'extendForeignObjectAsync',
			);

			assert.equal(
				write.target,
				'`system.adapter.${adapter.namespace}`',
			);
		}
	});

	it('does not list the legacy executable script for npm distribution', function () {
		assert.ok(Array.isArray(metadata.files));

		assert.equal(
			metadata.files.includes(legacyFile),
			false,
		);

		assert.equal(
			fs.existsSync(path.join(root, legacyFile)),
			true,
		);
	});

	it('includes the current web extension in the npm file list', function () {
		assert.ok(Array.isArray(metadata.files));
		assert.ok(metadata.files.includes(extensionFile));

		assert.ok(
			fs.statSync(
				path.join(root, extensionFile),
			).isFile(),
		);
	});

	it('registers the current web extension instead of the legacy grid', function () {
		assert.equal(
			ioMetadata.common.webExtension,
			extensionFile,
		);

		assert.match(
			read(extensionFile),
			/module\.exports\s*=\s*BlinkWebExtension\s*;/,
		);
	});

	it('explicitly rejects legacy port 8085 in the DNS relay TLS policy', function () {
		assertLegacyPortRejected(
			'lib/relay-tls-policy.js',
		);
	});

	it('explicitly rejects legacy port 8085 in the IP relay TLS policy', function () {
		assertLegacyPortRejected(
			'lib/relay-ip-tls-policy.js',
		);
	});
});
