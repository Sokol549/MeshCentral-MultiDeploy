/**
 * Automated Test Suite for MeshCentral MultiDeploy AI Agent Engine (Cross-Platform Offline)
 * Covers:
 * 1-14: Baseline plugin routes, settings, tagging, mocked AI proxy, WS RPC,
 *       PowerShell wrapper validation, mocked web search, monitor filters,
 *       tag filtering, pharmacy list parsing, AI decisions, upgradeMode, canAiConfirmInstalled
 * 15-19: Stage 1 (v2.6.0) regression tests:
 *       expectedName/expectedVersion Uninstall diff + exit code 1641,
 *       retryFailedCurrentJob for AI Agent,
 *       skip LLM call on deterministic success + job.verifiedWorkingArgs cache,
 *       safe structured applyAiRemediation with injection blocking & responseid wait,
 *       validatePowerShellScript static validator + < 7500 length check
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { execFileSync, spawnSync } = require('child_process');

const multideployFactory = require('../multideploy.js');

/**
 * Strict static validator for generated PowerShell scripts.
 * Checks:
 * - No broken control characters (only \r, \n, \t allowed)
 * - Balanced single/double quotes (handling PS escaping: '' in '...', `" and "" in "...")
 * - Balanced {}, (), [] outside strings
 * - Presence of RESULT_JSON:
 * - EncodedCommand full length < 7500 chars
 */
function validatePowerShellScript(psCode, opts) {
    const errors = [];
    const options = opts || {};
    const requireResultJson = options.requireResultJson !== false;
    const maxCmdLen = options.maxCmdLen || 7500;

    if (typeof psCode !== 'string' || psCode.length === 0) {
        return { valid: false, errors: ['Empty PowerShell script'], cmdLength: 0 };
    }

    // Check for broken control characters
    for (let i = 0; i < psCode.length; i++) {
        const code = psCode.charCodeAt(i);
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
            errors.push(`Broken control char 0x${code.toString(16)} at index ${i}`);
            break;
        }
    }

    // Tokenize quotes and balanced brackets
    const stack = [];
    const pairs = { '{': '}', '(': ')', '[': ']' };
    const closers = { '}': '{', ')': '(', ']': '[' };
    let inSingle = false;
    let inDouble = false;

    for (let i = 0; i < psCode.length; i++) {
        const ch = psCode[i];
        const next = psCode[i + 1];

        if (inSingle) {
            if (ch === "'") {
                if (next === "'") {
                    i++; // escaped single quote ''
                } else {
                    inSingle = false;
                }
            }
            continue;
        }

        if (inDouble) {
            if (ch === '`') {
                i++; // PowerShell backtick escape inside double quotes
                continue;
            }
            if (ch === '"') {
                if (next === '"') {
                    i++; // escaped double quote ""
                } else {
                    inDouble = false;
                }
            }
            continue;
        }

        if (ch === "'") {
            inSingle = true;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            continue;
        }
        if (pairs[ch]) {
            stack.push({ ch, idx: i });
        } else if (closers[ch]) {
            if (stack.length === 0 || stack[stack.length - 1].ch !== closers[ch]) {
                errors.push(`Unmatched closer '${ch}' at index ${i}`);
                break;
            }
            stack.pop();
        }
    }

    if (inSingle) errors.push('Unclosed single quote');
    if (inDouble) errors.push('Unclosed double quote');
    if (stack.length > 0) {
        errors.push(`Unclosed '${stack[stack.length - 1].ch}' at index ${stack[stack.length - 1].idx}`);
    }

    if (requireResultJson && !psCode.includes('RESULT_JSON:')) {
        errors.push('Missing RESULT_JSON: marker');
    }

    // Windows PowerShell 5.1 compatibility checks:
    // 1. Helper function names must start with _md to avoid AllScope built-in alias collisions (e.g. 'r' -> Invoke-History, 'h' -> Get-History)
    const fnMatches = psCode.matchAll(/\bfunction\s+([A-Za-z0-9_-]+)/g);
    for (const m of fnMatches) {
        const fnName = m[1];
        if (!fnName.startsWith('_md')) {
            errors.push(`PowerShell function '${fnName}' must start with '_md' to avoid built-in alias collisions (e.g. r -> Invoke-History)`);
        }
    }
    // 2. -LP is a PowerShell 6+ parameter alias (fails on Windows PowerShell 5.1 with NamedParameterNotFound)
    if (/\s-LP\b/.test(psCode)) {
        errors.push("PowerShell 6+ parameter alias '-LP' is incompatible with Windows PowerShell 5.1 (use -LiteralPath)");
    }
    // 3. Numeric 'L' suffix (e.g. 0L) is PowerShell 6.2+ only (fails on Windows PowerShell 5.1 with ParserError)
    if (/(?:^|[=\s(;+\-*/])\d+L\b/.test(psCode)) {
        errors.push("PowerShell 6.2+ numeric 'L' literal is incompatible with Windows PowerShell 5.1 (use [int64])");
    }
    // 4. Ambiguous .IndexOf($x, <int>) binds to startIndex instead of StringComparison
    if (/\.IndexOf\([^,]+,\s*\d+\s*\)/.test(psCode)) {
        errors.push("Ambiguous .IndexOf(..., <int>) binds to startIndex instead of [StringComparison]");
    }

    const encoded = Buffer.from(psCode, 'utf16le').toString('base64');
    const fullCmd = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + encoded;
    if (fullCmd.length >= maxCmdLen) {
        errors.push(`Full command length ${fullCmd.length} >= ${maxCmdLen}`);
    }

    return { valid: errors.length === 0, errors, cmdLength: fullCmd.length, encoded };
}

function findPowerShellBinary() {
    for (const bin of ['pwsh', 'powershell.exe']) {
        try {
            const res = spawnSync(bin, ['-NoProfile', '-NonInteractive', '-Command', 'Write-Output OK'], {
                encoding: 'utf8',
                timeout: 5000
            });
            if (res.status === 0 && String(res.stdout || '').includes('OK')) {
                return bin;
            }
        } catch (e) {}
    }
    return null;
}

/**
 * Deterministic local mock HTTP server for OpenAI-compatible API, SilentInstallHQ, and Winget.run.
 * Zero external internet calls.
 */
function startMockHttpServer() {
    return new Promise((resolve) => {
        const stats = { aiCalls: 0, silentHqCalls: 0, wingetCalls: 0 };
        const server = http.createServer((req, res) => {
            const reqUrl = req.url || '';
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                res.setHeader('Content-Type', 'application/json');

                // OpenAI-compatible chat completions
                if (req.method === 'POST' && reqUrl.startsWith('/v1/chat/completions')) {
                    stats.aiCalls++;
                    let parsed = {};
                    try { parsed = JSON.parse(body || '{}'); } catch (e) {}
                    const userMsg = (parsed.messages || []).find(m => m.role === 'user');
                    const userText = userMsg ? String(userMsg.content || '') : '';

                    // Respond to aiTest
                    if (userText.includes('РАБОТАЕТ')) {
                        res.writeHead(200);
                        return res.end(JSON.stringify({
                            id: 'chatcmpl-mock-test',
                            model: parsed.model || 'mock-model',
                            choices: [{ message: { role: 'assistant', content: 'РАБОТАЕТ' } }]
                        }));
                    }

                    // Respond to aiChat installation probe evaluation
                    res.writeHead(200);
                    return res.end(JSON.stringify({
                        id: 'chatcmpl-mock-eval',
                        model: parsed.model || 'mock-model',
                        choices: [{
                            message: {
                                role: 'assistant',
                                content: JSON.stringify({
                                    installed: true,
                                    confidence: 96,
                                    summary: 'Установка 1С:Предприятие подтверждена событиями MsiInstaller (mock).',
                                    retry_needed: false
                                })
                            }
                        }]
                    }));
                }

                // SilentInstallHQ mock
                if (req.method === 'GET' && reqUrl.startsWith('/wp-json/wp/v2/posts')) {
                    stats.silentHqCalls++;
                    res.writeHead(200);
                    return res.end(JSON.stringify([{
                        title: { rendered: 'AnyDesk Silent Install (Mock)' },
                        link: 'http://127.0.0.1/anydesk-silent',
                        content: { rendered: '<p>Install silently with --install "C:\\Program Files\\AnyDesk" --start-with-win --silent</p>' }
                    }]));
                }

                // Winget.run mock
                if (req.method === 'GET' && reqUrl.startsWith('/v2/packages')) {
                    stats.wingetCalls++;
                    res.writeHead(200);
                    return res.end(JSON.stringify({
                        Packages: [{
                            Id: 'AnyDeskSoftwareGmbH.AnyDesk',
                            Latest: {
                                Name: 'AnyDesk',
                                Publisher: 'AnyDesk Software GmbH',
                                Tags: ['remote-desktop'],
                                Description: 'Fast remote desktop access (mock).'
                            }
                        }]
                    }));
                }

                res.writeHead(404);
                res.end(JSON.stringify({ error: 'Not found: ' + reqUrl }));
            });
        });

        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                stats,
                close: () => new Promise(r => server.close(r))
            });
        });
    });
}

/**
 * Simulates the Uninstall registry verification condition from buildWindowsInstallWrapperScript
 * for deterministic contract testing without powershell.exe.
 */
function simulateUninstallCheck({ beforeMap, afterMap, expectedName, expectedVersion, exitCode }) {
    let ok = false;
    let appName = null;
    let appVersion = null;
    const en = String(expectedName || '').toLowerCase();
    const ev = String(expectedVersion || '');

    for (const [k, e] of Object.entries(afterMap)) {
        if (!e || !e.N) continue;
        const isNewKey = !Object.prototype.hasOwnProperty.call(beforeMap, k);
        const versionChanged = !isNewKey && beforeMap[k].V !== e.V;
        const exactNameAndVersion = Boolean(en && ev && e.N.toLowerCase().includes(en) && e.V === ev);
        if (isNewKey || versionChanged || exactNameAndVersion) {
            ok = true;
            appName = e.N;
            appVersion = e.V || null;
            break;
        }
    }

    let status = 'failed';
    if (ok && (exitCode === 3010 || exitCode === 1641)) {
        status = 'installed_reboot_required';
    } else if (ok) {
        status = 'installed';
    } else if (!ok && (exitCode === 1618 || exitCode === 32)) {
        status = 'retry_busy';
    }

    return { status, installed: ok, exit_code: exitCode, app_name: appName, app_version: appVersion };
}

// Mock MeshCentral environment
const testDataDir = path.join(__dirname, 'test-mesh-data');
if (fs.existsSync(testDataDir)) fs.rmSync(testDataDir, { recursive: true, force: true });
fs.mkdirSync(testDataDir, { recursive: true });

const testNodesDb = {
    'node//pharmacy_01': {
        _id: 'node//pharmacy_01',
        name: 'Аптека №1 (Касса 1)',
        meshid: 'mesh//pharmacies_group',
        os: 'Windows 10 Pro',
        tags: ['windows', 'retail']
    },
    'node//pharmacy_02': {
        _id: 'node//pharmacy_02',
        name: 'Аптека №2 (Касса 2)',
        meshid: 'mesh//pharmacies_group',
        os: 'Windows 11',
        tags: []
    }
};

let dispatchedEvents = [];

const mockMeshServer = {
    datapath: testDataDir,
    db: {
        Get: function (id, cb) {
            if (testNodesDb[id]) cb(null, [testNodesDb[id]]);
            else cb(null, []);
        },
        Set: function (node, cb) {
            testNodesDb[node._id] = node;
            if (cb) cb(null);
        },
        GetAllType: function (type, cb) {
            if (type === 'node') cb(null, Object.values(testNodesDb));
            else if (type === 'mesh') cb(null, [{ _id: 'mesh//test', name: 'Test Mesh' }]);
            else cb(null, []);
        }
    },
    DispatchEvent: function (targets, parent, evt) {
        dispatchedEvents.push({ targets, parent, evt });
    },
    webserver: {
        wsagents: {}
    }
};

async function runTests() {
    const mockHttp = await startMockHttpServer();

    try {
        const plugin = multideployFactory({
            meshServer: mockMeshServer,
            silentInstallHqBaseUrl: mockHttp.baseUrl,
            wingetBaseUrl: mockHttp.baseUrl
        });

        // Mock Express app to capture registered routes
        const routes = { get: {}, post: {} };
        const mockApp = {
            get: function (route, handler) { routes.get[route] = handler; },
            post: function (route, handler) { routes.post[route] = handler; }
        };

        plugin.hook_setupHttpHandlers({ app: mockApp });

        function simulateRequest(method, routePath, bodyObj, queryObj, opts) {
            const options = opts || {};
            return new Promise((resolve) => {
                let handler = method === 'GET' ? routes.get[routePath] : routes.post[routePath];
                let routeParams = options.params || {};
                if (!handler) {
                    const table = method === 'GET' ? routes.get : routes.post;
                    for (const pattern of Object.keys(table)) {
                        if (pattern.includes(':')) {
                            const regex = new RegExp('^' + pattern.replace(/:[^/]+/g, '([^/]+)') + '$');
                            const m = routePath.match(regex);
                            if (m) {
                                handler = table[pattern];
                                const paramNames = (pattern.match(/:[^/]+/g) || []).map(p => p.slice(1));
                                paramNames.forEach((name, idx) => { routeParams[name] = m[idx + 1]; });
                                break;
                            }
                        }
                    }
                }
                if (!handler) {
                    return resolve({ statusCode: 404, body: { error: 'Route not found: ' + routePath } });
                }

                const rawBody = bodyObj ? JSON.stringify(bodyObj) : '';
                const req = {
                    headers: Object.assign({ 'content-type': 'application/json' }, options.headers || {}),
                    params: routeParams,
                    query: queryObj || {},
                    session: options.unauthenticated ? null : (options.session !== undefined ? options.session : { userid: 'user//admin' }),
                    on: function (event, cb) {
                        if (event === 'data' && rawBody) cb(Buffer.from(rawBody));
                        if (event === 'end') cb();
                    }
                };

                let responseStatusCode = 200;
                const chunks = [];
                const res = {
                    status: function (code) { responseStatusCode = code; return res; },
                    writeHead: function (code) { responseStatusCode = code; return res; },
                    write: function (chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); },
                    end: function (chunk) {
                        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                        resolve({ statusCode: responseStatusCode, body: Buffer.concat(chunks) });
                    },
                    on: function () {},
                    once: function () {},
                    emit: function () {},
                    json: function (data) { resolve({ statusCode: responseStatusCode, body: data }); },
                    send: function (data) { resolve({ statusCode: responseStatusCode, body: data }); }
                };

                handler(req, res);
            });
        }

        console.log('--- Starting MultiDeploy AI Agent Tests (Offline Suite) ---');

        // 1. Check routes registration
        console.log('\n[Test 1] Verifying HTTP routes registration...');
        assert.strictEqual(typeof routes.get['/plugin/multideploy/api/settings'], 'function', 'Settings GET route missing');
        assert.strictEqual(typeof routes.post['/plugin/multideploy/api/settings'], 'function', 'Settings POST route missing');
        assert.strictEqual(typeof routes.post['/plugin/multideploy/api/ai-chat'], 'function', 'AI Chat route missing');
        assert.strictEqual(typeof routes.post['/plugin/multideploy/api/ai-test'], 'function', 'AI Test route missing');
        assert.strictEqual(typeof routes.post['/plugin/multideploy/api/add-tag'], 'function', 'Add Tag route missing');
        console.log('✅ All 5 AI Agent routes registered successfully');

        // 2. Settings GET/POST test
        console.log('\n[Test 2] Testing Settings API...');
        const getRes = await simulateRequest('GET', '/plugin/multideploy/api/settings');
        assert.strictEqual(getRes.statusCode, 200);
        assert.strictEqual(getRes.body.ok, true);
        assert.strictEqual(getRes.body.settings.aiModel, 'gpt-6.2-sol');
        assert.strictEqual(getRes.body.settings.aiBaseUrl, 'https://ai.starimg.ru/v1');

        const updateRes = await simulateRequest('POST', '/plugin/multideploy/api/settings', {
            aiMaxRetries: 3,
            aiVerificationTimeout: 120,
            aiBaseUrl: mockHttp.baseUrl + '/v1',
            aiApiKey: 'test-mock-key'
        });
        assert.strictEqual(updateRes.statusCode, 200);
        assert.strictEqual(updateRes.body.settings.aiMaxRetries, 3);
        assert.strictEqual(updateRes.body.settings.aiVerificationTimeout, 120);
        console.log('✅ Settings GET and POST working as expected');

        // 3. MeshCentral Tagging API test
        console.log('\n[Test 3] Testing MeshCentral Tagging API (/api/add-tag)...');
        dispatchedEvents = [];
        const tagRes1 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', {
            nodeId: 'node//pharmacy_01',
            tag: '1C_v2.5_ok'
        });
        assert.strictEqual(tagRes1.statusCode, 200);
        assert.strictEqual(tagRes1.body.ok, true);
        assert(tagRes1.body.tags.includes('1C_v2.5_ok'), 'Tag not present in node tags');
        assert.strictEqual(testNodesDb['node//pharmacy_01'].tags.includes('1C_v2.5_ok'), true);
        assert.strictEqual(dispatchedEvents.length, 1, 'DispatchEvent was not fired');
        assert.strictEqual(dispatchedEvents[0].evt.action, 'changenode');
        console.log('✅ Tagging saved to DB and DispatchEvent emitted');

        // Idempotency
        const tagRes2 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', {
            nodeId: 'node//pharmacy_01',
            tag: '1C_v2.5_ok'
        });
        assert.strictEqual(tagRes2.body.tags.filter(t => t === '1C_v2.5_ok').length, 1, 'Duplicate tag inserted');
        console.log('✅ Tag idempotency verified (no duplicates)');

        // Edge cases
        const tagBad1 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', { nodeId: '', tag: 'test' });
        assert.strictEqual(tagBad1.statusCode, 400);
        const tagBad2 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', { nodeId: 'node//unknown', tag: 'test' });
        assert.strictEqual(tagBad2.body.ok, false);
        console.log('✅ Tag API edge cases handled correctly');

        // 4. AI Connection test (/api/ai-test) via local mock server
        console.log('\n[Test 4] Testing AI Connection via local mock HTTP server (/api/ai-test)...');
        const aiTestRes = await simulateRequest('POST', '/plugin/multideploy/api/ai-test', {});
        assert.strictEqual(aiTestRes.body.ok, true, 'Mock AI test failed: ' + (aiTestRes.body.error || ''));
        assert(aiTestRes.body.latencyMs >= 0, 'Invalid latency');
        assert.strictEqual(aiTestRes.body.reply, 'РАБОТАЕТ');
        console.log('✅ Mock AI Connection successful: model=' + aiTestRes.body.model + ', reply="' + aiTestRes.body.reply + '"');

        // 5. AI Evaluation of Installation Probe (/api/ai-chat) via local mock server
        console.log('\n[Test 5] Testing AI Evaluation of installation probe via mock (/api/ai-chat)...');
        const aiChatRes = await simulateRequest('POST', '/plugin/multideploy/api/ai-chat', {
            messages: [
                {
                    role: 'system',
                    content: 'Ты — ИИ-инженер MeshCentral. Отвечай строго в JSON.'
                },
                {
                    role: 'user',
                    content: JSON.stringify({
                        targetNode: 'Аптека №12 (Касса)',
                        fileName: '1C_Enterprise_8.3.25.msi',
                        exitCode: 0
                    })
                }
            ]
        });
        assert.strictEqual(aiChatRes.statusCode, 200);
        assert.strictEqual(aiChatRes.body.ok, true);
        const rawContent = aiChatRes.body.data.choices[0].message.content.trim();
        const verdict = JSON.parse(rawContent);
        assert.strictEqual(verdict.installed, true);
        assert(verdict.confidence >= 80);
        assert(typeof verdict.summary === 'string' && verdict.summary.length > 5);
        console.log('✅ Mock AI Analysis verdict received: installed=' + verdict.installed + ', confidence=' + verdict.confidence + '%');

        // 6. Test WebSocket RPC (obj.serveraction)
        console.log('\n[Test 6] Testing WebSocket RPC (obj.serveraction)...');
        let wsSent = [];
        const mockClient = {
            user: { _id: 'user//admin', siteadmin: -1 },
            ws: {
                send: function (str) { wsSent.push(JSON.parse(str)); }
            }
        };
        plugin.serveraction({ pluginaction: 'getSettings', requestId: 'req_1' }, mockClient);
        assert.strictEqual(wsSent.length, 1);
        assert.strictEqual(wsSent[0].method, 'onMultiDeployMessage');
        assert.strictEqual(wsSent[0].requestId, 'req_1');
        assert.strictEqual(wsSent[0].ok, true);
        assert.strictEqual(wsSent[0].settings.aiModel, 'gpt-6.2-sol');
        assert(wsSent[0].settings.aiApiKey.startsWith('***'), 'API key should be masked in getSettings');

        plugin.serveraction({ pluginaction: 'addTag', requestId: 'req_2', nodeId: 'node//pharmacy_02', tag: 'WS_TAG_OK' }, mockClient);
        assert.strictEqual(wsSent.length, 2);
        assert.strictEqual(wsSent[1].requestId, 'req_2');
        assert.strictEqual(wsSent[1].ok, true);
        assert(testNodesDb['node//pharmacy_02'].tags.includes('WS_TAG_OK'));
        console.log('✅ WebSocket RPC (getSettings with masking & addTag) passed');

        // 7. Test PowerShell Install Wrapper, UTF-16LE Base64 Cyrillic encoding, RESULT_JSON parser, and retry args
        console.log('\n[Test 7] Testing PowerShell wrapper, UTF-16LE Base64 Cyrillic encoding, and RESULT_JSON parser...');
        global.window = global;
        global.btoa = function (bin) { return Buffer.from(bin, 'binary').toString('base64'); };
        global.document = {
            head: { appendChild: function () {} },
            body: { appendChild: function () {} },
            createElement: function () { return { style: {}, head: {}, appendChild: function () {} }; },
            getElementById: function () { return null; },
            querySelector: function () { return null; }
        };
        const origSetInterval = global.setInterval;
        global.setInterval = function () { return 0; };
        plugin.onWebUIStartupEnd();
        global.setInterval = origSetInterval;

        const ui = global.window.MultiDeployPlugin;
        assert(ui && typeof ui.buildWindowsInstallWrapperScript === 'function', 'buildWindowsInstallWrapperScript missing');
        assert(typeof ui.encodePowerShellUtf16LE === 'function', 'encodePowerShellUtf16LE missing');
        assert(typeof ui.parseWrapperResultJson === 'function', 'parseWrapperResultJson missing');

        // Verify UTF-16LE Base64 encoding preserves Cyrillic & special characters
        const cyrillicTestName = 'Аптека №1 — "Тест" & (1С:Предприятие) ёЁ';
        const psEchoScript = [
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
            "$obj = [ordered]@{ status = 'installed'; installed = $true; exit_code = 0; app_name = '" + cyrillicTestName.replace(/'/g, "''") + "'; app_version = '8.3.25'; file_verified = $true; log_tail = $null };",
            "Write-Output 'NOISY_INSTALLER_LINE_1';",
            "Write-Output ('RESULT_JSON:' + ($obj | ConvertTo-Json -Compress))"
        ].join('\n');

        const encodedEcho = ui.encodePowerShellUtf16LE(psEchoScript);
        assert.strictEqual(Buffer.from(encodedEcho, 'base64').toString('utf16le'), psEchoScript, 'UTF-16LE roundtrip mismatch');

        const echoValidation = validatePowerShellScript(psEchoScript);
        assert.strictEqual(echoValidation.valid, true, 'Echo script failed validation: ' + echoValidation.errors.join('; '));

        const psBin = findPowerShellBinary();
        if (psBin) {
            const psStdout = execFileSync(psBin, [
                '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedEcho
            ], { encoding: 'utf8', timeout: 15000 });
            const parsedCyrillic = ui.parseWrapperResultJson(psStdout);
            assert(parsedCyrillic && parsedCyrillic.app_name === cyrillicTestName);
            console.log(`✅ Real ${psBin} -EncodedCommand UTF-16LE -> UTF-8 Cyrillic roundtrip verified`);
        } else {
            // Offline Linux fallback: UTF-16LE roundtrip + static validator + contract fixture
            const fixtureStdout = 'NOISY_INSTALLER_LINE_1\nRESULT_JSON:' + JSON.stringify({
                status: 'installed',
                installed: true,
                exit_code: 0,
                app_name: cyrillicTestName,
                app_version: '8.3.25',
                file_verified: true,
                log_tail: null
            });
            const parsedCyrillic = ui.parseWrapperResultJson(fixtureStdout);
            assert(parsedCyrillic && parsedCyrillic.status === 'installed' && parsedCyrillic.app_name === cyrillicTestName);
            console.log('✅ UTF-16LE Base64 Cyrillic roundtrip + static validator verified (no pwsh/powershell.exe on host)');
        }

        // Verify wrapper script generation for EXE and MSI (syntax & structure)
        const exeWrapper = ui.buildWindowsInstallWrapperScript({
            fullPath: 'C:\\Аптека\\dahua_monitor.exe',
            runArgs: '/S',
            expectedName: 'Dahua Zabbix Monitor',
            expectedVersion: '2.1.0',
            expectedFile: 'C:\\zabbix\\dahua\\dahua_monitor.exe'
        });
        assert(exeWrapper.includes('[Console]::OutputEncoding=[Text.Encoding]::UTF8'), 'Missing UTF8 OutputEncoding');
        assert(exeWrapper.includes('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'), 'Missing x64 Uninstall');
        assert(exeWrapper.includes('HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'), 'Missing WOW6432Node Uninstall');
        assert(exeWrapper.includes('sleep 3'), 'Missing 3s polling interval');
        assert(exeWrapper.includes('RESULT_JSON:'), 'Missing RESULT_JSON marker');
        const exeCheck = validatePowerShellScript(exeWrapper);
        assert.strictEqual(exeCheck.valid, true, 'EXE wrapper invalid: ' + exeCheck.errors.join('; '));
        assert(exeCheck.cmdLength < 7500, 'Command length (' + exeCheck.cmdLength + ') exceeds safe cmd.exe 8191 limit');
        console.log('✅ EXE wrapper valid, length: ' + exeCheck.cmdLength + ' chars (< 7500)');

        const msiWrapper = ui.buildWindowsInstallWrapperScript({
            fullPath: 'C:\\Temp\\1c_setup.msi',
            runArgs: '/qn /norestart',
            expectedName: '',
            expectedVersion: '',
            expectedFile: ''
        });
        assert(msiWrapper.includes("saps 'msiexec.exe'"), 'Missing msiexec invocation');
        assert(msiWrapper.includes('/L*V'), 'Missing MSI verbose log flag');
        const msiCheck = validatePowerShellScript(msiWrapper);
        assert.strictEqual(msiCheck.valid, true, 'MSI wrapper invalid: ' + msiCheck.errors.join('; '));

        // Verify RESULT_JSON parser edge cases
        assert.strictEqual(ui.parseWrapperResultJson('random output without marker'), null);
        assert.strictEqual(ui.parseWrapperResultJson('RESULT_JSON:{bad json'), null);
        const rebootParsed = ui.parseWrapperResultJson('line1\nRESULT_JSON:{"status":"installed_reboot_required","installed":true,"exit_code":3010,"app_name":"Test","app_version":"1.0","file_verified":false,"log_tail":null}\n');
        assert.strictEqual(rebootParsed.status, 'installed_reboot_required');
        assert.strictEqual(rebootParsed.exit_code, 3010);

        // Verify alternative silent args progression with triedArgs & detectedSignature
        assert.strictEqual(ui.getNextAlternativeSilentArgs('dahua_monitor.exe', '/S', 1, null, ['/S']), '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('dahua_monitor.exe', '/S', 2, null, ['/S', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART']), '/s');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('app.exe', '/S', 1, null, ['/S'], { hint: 'Inno Setup', args: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' }), '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('app.msi', '/qn /norestart', 1, null, ['/qn /norestart']), null);
        console.log('✅ Wrapper script, RESULT_JSON parser, and triedArgs progression verified');

        // 8. Test Web Search for silent install args (webSearchSilentArgs) via local mock HTTP server
        console.log('\n[Test 8] Testing mocked silent-switch search (SilentInstallHQ + Winget.run)...');
        const webSearchRes = await new Promise((resolve) => {
            const wsHookClient = {
                user: { _id: 'user//admin', siteadmin: -1 },
                ws: {
                    send: function (str) {
                        const msg = JSON.parse(str);
                        if (msg.requestId === 'req_web_1') resolve(msg);
                    }
                }
            };
            plugin.serveraction({ pluginaction: 'webSearchSilentArgs', requestId: 'req_web_1', query: 'AnyDesk_7.1.exe' }, wsHookClient);
        });
        assert.strictEqual(webSearchRes.ok, true);
        assert.strictEqual(webSearchRes.query, 'AnyDesk');
        assert.strictEqual(webSearchRes.results.length, 2, 'Expected 2 mocked results (SilentInstallHQ + Winget)');
        assert.strictEqual(mockHttp.stats.silentHqCalls, 1);
        assert.strictEqual(mockHttp.stats.wingetCalls, 1);
        assert(webSearchRes.results[0].flagsFound.includes('--install'));
        console.log('✅ Mocked online search returned 2 sources for "' + webSearchRes.query + '"');

        // 9. Test Monitor Filters, Log Export, and AI Verdict toggle
        console.log('\n[Test 9] Testing monitor filters, log export, and AI verdict toggle...');
        assert.strictEqual(typeof ui.matchesMonitorFilter, 'function');
        assert.strictEqual(typeof ui.setMonitorFilter, 'function');
        assert.strictEqual(typeof ui.buildExportLogText, 'function');
        assert.strictEqual(typeof ui.toggleAiVerdict, 'function');

        assert.strictEqual(ui.matchesMonitorFilter({ status: 'completed' }, 'completed'), true);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'failed' }, 'completed'), false);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'failed' }, 'failed'), true);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'uploading' }, 'progress'), true);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'verifying' }, 'progress'), true);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'completed' }, 'progress'), false);
        assert.strictEqual(ui.matchesMonitorFilter({ status: 'failed' }, 'all'), true);

        ui.setMonitorFilter('failed');
        assert.strictEqual(ui.monitorFilter, 'failed');
        ui.setMonitorFilter('failed');
        assert.strictEqual(ui.monitorFilter, 'all');

        const mockJob = {
            fileName: 'dahua_monitor.exe',
            destPath: 'C:\\Temp',
            tag: 'Dahua',
            nodes: {
                'node//ok_1': {
                    name: 'Аптека 1 — Касса',
                    ip: '10.0.0.1',
                    status: 'completed',
                    attempts: 1,
                    stageText: 'Установлено',
                    tagAdded: true,
                    aiVerdict: { summary: 'Установка подтверждена в реестре', confidence: 98 },
                    log: ['[10:00:01] Файл передан', '[10:00:15] Установка завершена (код 0)']
                },
                'node//fail_1': {
                    name: 'Аптека 2 — Касса ИБ',
                    ip: '10.0.0.2',
                    status: 'failed',
                    attempts: 3,
                    stageText: 'Установка не подтверждена (код 1)',
                    error: 'ValueError: Invalid target name',
                    exitCode: 1,
                    aiVerdict: { summary: 'Сбой после 3 попыток', confidence: 90 },
                    log: ['[10:01:00] Попытка 1', '[10:02:00] Ошибка exit_code=1']
                }
            }
        };

        const successLog = ui.buildExportLogText(mockJob, 'completed');
        assert(successLog.includes('Аптека 1 — Касса'));
        assert(!successLog.includes('Аптека 2 — Касса ИБ'));
        assert(successLog.includes('Установка завершена (код 0)'));

        const failedLog = ui.buildExportLogText(mockJob, 'failed');
        assert(failedLog.includes('Аптека 2 — Касса ИБ'));
        assert(!failedLog.includes('Аптека 1 — Касса'));
        assert(failedLog.includes('Ошибка exit_code=1'));

        ui.toggleAiVerdict(encodeURIComponent('node//fail_1'));
        assert.strictEqual(ui.expandedVerdicts['node//fail_1'], true);
        ui.toggleAiVerdict(encodeURIComponent('node//fail_1'));
        assert.strictEqual(ui.expandedVerdicts['node//fail_1'], false);
        console.log('✅ Monitor filters, log export, and AI verdict toggle verified');

        // 10. Test Tag filtering combined with search & /api/nodes tags
        console.log('\n[Test 10] Testing tag filtering combined with search and /api/nodes tags...');
        const nodesApiRes = await simulateRequest('GET', '/plugin/multideploy/api/nodes');
        assert.strictEqual(nodesApiRes.statusCode, 200);
        const taggedNode = nodesApiRes.body.nodes.find(n => n._id === 'node//pharmacy_01');
        assert(taggedNode && Array.isArray(taggedNode.tags) && taggedNode.tags.includes('1C_v2.5_ok'));

        ui.nodes = [
            { _id: 'n1', name: 'г. Анапа - касса ИБ', meshid: 'm1', ip: '10.1.1.1', os: 'Windows', tags: ['Dahua', '1C'] },
            { _id: 'n2', name: 'г. Анапа - касса 2', meshid: 'm1', ip: '10.1.1.2', os: 'Windows', tags: ['1C'] },
            { _id: 'n3', name: 'г. Абинск - касса ИБ', meshid: 'm2', ip: '10.1.2.1', os: 'Windows', tags: [] }
        ];
        assert.deepStrictEqual(ui.getAvailableTags(), ['1C', 'Dahua']);
        const tagOptsHtml = ui.buildTagFilterOptions('no:Dahua');
        assert(tagOptsHtml.includes('value="has:Dahua"') && tagOptsHtml.includes('value="no:Dahua"'));
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[0], 'all', 'has:Dahua', 'анапа'), true);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[1], 'all', 'has:Dahua', 'анапа'), false);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[1], 'all', 'no:Dahua', 'анапа'), true);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', 'no:Dahua', 'анапа'), false);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', '__no_tags__', 'абинск'), true);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[0], 'all', '__has_any__', 'иб'), true);
        assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', '__has_any__', 'иб'), false);
        console.log('✅ Tag filtering + search combination verified');

        // 11. Test smart pharmacy list parsing
        console.log('\n[Test 11] Testing smart pharmacy address list parsing & must-contain filter...');
        const sampleList = 'Михайловск — ул. Ленина, 198; Серова, 486/1; мкр. Любимово, 2; Адмирала Крузенштерна, 6, к. 3; Будённовск — ул. Чехова, 197.';
        const parsedTokens = ui.parsePharmacyTokens(sampleList);
        assert.strictEqual(parsedTokens.length, 5);

        ui.nodes = [
            { _id: 'p1', name: 'г. Михайловск, ул. Ленина, д. 198 - касса ИБ', ip: '10.0.1.1', online: true },
            { _id: 'p2', name: 'г. Михайловск, ул. Ленина, д. 198 - касса 2', ip: '10.0.1.2', online: true },
            { _id: 'p3', name: 'г. Анапа, ул. Ленина, д. 180 - касса ИБ', ip: '10.0.1.3', online: true },
            { _id: 'p4', name: 'г. Краснодар, мкр. Любимово, д. 2 - касса ИБ', ip: '10.0.1.4', online: true },
            { _id: 'p5', name: 'г. Краснодар, ул. Адмирала Крузенштерна, д. 6, корп. 3 - касса ИБ', ip: '10.0.1.5', online: true },
            { _id: 'p6', name: 'г. Буденновск, ул. Чехова, д. 197 - касса ИБ', ip: '10.0.1.6', online: true },
            { _id: 'p7', name: 'г. Ставрополь, ул. Серова, д. 486/1 - касса 1', ip: '10.0.1.7', online: true }
        ];
        const origGetEl = global.document.getElementById;
        const mockStatusEl = { innerText: '' };
        global.document.getElementById = function (id) {
            if (id === 'md-ai-targets-text') return { value: sampleList };
            if (id === 'md-ai-must-contain') return { value: 'ИБ' };
            if (id === 'md-ai-apply-filters') return { checked: false };
            if (id === 'md-ai-match-status') return mockStatusEl;
            return origGetEl ? origGetEl(id) : null;
        };
        ui.selectNodesByPharmacyText();
        global.document.getElementById = origGetEl;

        assert.strictEqual(!!ui.selectedNodes['p1'], true);
        assert.strictEqual(!!ui.selectedNodes['p2'], false);
        assert.strictEqual(!!ui.selectedNodes['p3'], false);
        assert.strictEqual(!!ui.selectedNodes['p4'], true);
        assert.strictEqual(!!ui.selectedNodes['p5'], true);
        assert.strictEqual(!!ui.selectedNodes['p6'], true);
        assert.strictEqual(!!ui.selectedNodes['p7'], false);
        console.log('✅ Smart pharmacy address parsing + "ИБ" must-contain filter verified');

        // 12. Test AI Agent autonomous decision modes
        console.log('\n[Test 12] Testing AI Agent autonomous decision modes...');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('dahua_monitor.exe', '--install --quiet', 1, { decision: 'stop_fail', root_cause: 'prerequisite' }, ['--install --quiet']), null);
        assert.strictEqual(ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'retry_same_args', root_cause: 'locked_file' }, ['/qn /norestart']), '/qn /norestart');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'retry_new_args', alternative_args: '/qn ALLUSERS=1 /norestart' }, ['/qn /norestart']), '/qn ALLUSERS=1 /norestart');
        console.log('✅ AI Agent autonomous decision modes verified');

        // 13. Test upgradeMode handling for MSI 1638 / already_installed
        console.log('\n[Test 13] Testing upgradeMode handling for already_installed / 1638...');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'stop_fail', root_cause: 'already_installed' }, ['/qn /norestart'], null, false, 1638), null);
        assert.strictEqual(ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'stop_fail', root_cause: 'already_installed' }, ['/qn /norestart'], null, true, 1638), '/qn REINSTALL=ALL REINSTALLMODE=vomus /norestart');
        console.log('✅ upgradeMode MSI 1638 / already_installed handling verified');

        // 14. Test canAiConfirmInstalled
        console.log('\n[Test 14] Testing canAiConfirmInstalled...');
        assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 0, installed: false }, { decision: 'confirm_installed' }), true);
        assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 3010, installed: false }, { decision: 'confirm_installed' }), true);
        assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 1641, installed: false }, { decision: 'confirm_installed' }), true);
        assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 1, installed: false }, { decision: 'confirm_installed' }), false);
        assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 0, installed: false }, { decision: 'stop_fail' }), false);
        console.log('✅ canAiConfirmInstalled verified');

        // ============================================================
        // STAGE 1 (v2.6.0) NEW REGRESSION TESTS (Tests 15-19)
        // ============================================================

        // 15. Uninstall diff fix (expectedName + expectedVersion) and exit code 1641
        console.log('\n[Test 15] Testing expectedName/expectedVersion Uninstall diff fix & exit code 1641...');
        assert(exeWrapper.includes("$ev='2.1.0'"), 'Wrapper missing $ev parameter');
        assert(exeWrapper.includes('($en -and $ev -and ($e.N -like "*$en*") -and ($e.V -eq $ev))'), 'Wrapper missing fixed expectedName+expectedVersion condition');
        assert(!exeWrapper.includes('($en -and ($e.N -like "*$en*")))'), 'Old buggy expectedName-only condition still present!');
        assert(exeWrapper.includes('$ec -in @(3010,1641)'), 'Wrapper missing exit code 1641 handling');

        const baseReg = { 'HKLM\\Uninstall\\App': { N: 'Dahua Zabbix Monitor', V: '1.0.0' } };
        // Bug case: old entry exists, installer failed (1603), version did NOT change
        const rFail = simulateUninstallCheck({
            beforeMap: baseReg,
            afterMap: baseReg,
            expectedName: 'Dahua Zabbix Monitor',
            expectedVersion: '',
            exitCode: 1603
        });
        assert.strictEqual(rFail.installed, false);
        assert.strictEqual(rFail.status, 'failed');

        // Version changed -> installed: true
        const rVerChange = simulateUninstallCheck({
            beforeMap: baseReg,
            afterMap: { 'HKLM\\Uninstall\\App': { N: 'Dahua Zabbix Monitor', V: '2.1.0' } },
            expectedName: 'Dahua Zabbix Monitor',
            expectedVersion: '',
            exitCode: 0
        });
        assert.strictEqual(rVerChange.installed, true);
        assert.strictEqual(rVerChange.status, 'installed');

        // Exact expectedName + expectedVersion match -> installed: true
        const rExact = simulateUninstallCheck({
            beforeMap: baseReg,
            afterMap: baseReg,
            expectedName: 'Dahua Zabbix Monitor',
            expectedVersion: '1.0.0',
            exitCode: 0
        });
        assert.strictEqual(rExact.installed, true);
        assert.strictEqual(rExact.status, 'installed');

        // Exit code 1641 -> installed_reboot_required
        const r1641 = simulateUninstallCheck({
            beforeMap: baseReg,
            afterMap: { 'HKLM\\Uninstall\\App': { N: 'Dahua Zabbix Monitor', V: '2.1.0' } },
            expectedName: 'Dahua Zabbix Monitor',
            expectedVersion: '2.1.0',
            exitCode: 1641
        });
        assert.strictEqual(r1641.installed, true);
        assert.strictEqual(r1641.status, 'installed_reboot_required');
        console.log('✅ expectedName/expectedVersion Uninstall diff fix & exit code 1641 verified');

        // 16. retryFailedCurrentJob for AI Agent
        console.log('\n[Test 16] Testing retryFailedCurrentJob for isAiAgent: true...');
        const origStartAi = ui.startAiDeploymentExecution;
        const origStartNative = ui.startNativeDeployment;
        let calledAiExec = 0;
        let calledNativeExec = 0;
        ui.startAiDeploymentExecution = function () { calledAiExec++; };
        ui.startNativeDeployment = function () { calledNativeExec++; };

        ui.activeJobId = 'ai_retry_test';
        ui.nativeJob = {
            jobId: 'ai_retry_test',
            isAiAgent: true,
            cancelled: true,
            status: 'completed',
            nodes: {
                'n_ok': { status: 'completed', attempts: 1, progress: 100, bytesTransferred: 1000, error: null, fileDelivered: true, stageText: 'Установлено' },
                'n_fail_delivered': { status: 'failed', attempts: 3, progress: 100, bytesTransferred: 1000, error: 'err1', fileDelivered: true, stageText: 'Ошибка' },
                'n_fail_undelivered': { status: 'failed', attempts: 2, progress: 40, bytesTransferred: 400, error: 'err2', fileDelivered: false, stageText: 'Ошибка передачи' }
            }
        };

        ui.retryFailedCurrentJob();
        ui.startAiDeploymentExecution = origStartAi;
        ui.startNativeDeployment = origStartNative;

        assert.strictEqual(calledAiExec, 1, 'Must call startAiDeploymentExecution for isAiAgent: true');
        assert.strictEqual(calledNativeExec, 0, 'Must NOT call startNativeDeployment for isAiAgent: true');
        assert.strictEqual(ui.nativeJob.cancelled, false);
        assert.strictEqual(ui.nativeJob.status, 'in_progress');
        assert.strictEqual(ui.nativeJob.nodes['n_ok'].status, 'completed', 'Completed node must remain untouched');
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].status, 'queued');
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].attempts, 1);
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].error, null);
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].fileDelivered, true, 'fileDelivered must be preserved');
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].progress, 100);
        assert.strictEqual(ui.nativeJob.nodes['n_fail_delivered'].stageText, 'В очереди (повтор)');
        assert.strictEqual(ui.nativeJob.nodes['n_fail_undelivered'].status, 'queued');
        assert.strictEqual(ui.nativeJob.nodes['n_fail_undelivered'].attempts, 1);
        assert.strictEqual(ui.nativeJob.nodes['n_fail_undelivered'].progress, 0);
        console.log('✅ retryFailedCurrentJob for AI Agent verified');

        // 17. Skip LLM call on deterministic success + job.verifiedWorkingArgs caching
        console.log('\n[Test 17] Testing LLM skip on installed & job.verifiedWorkingArgs cache...');
        let llmVerifyCalls = 0;
        let usedArgsHistory = [];
        const origVerify = ui.verifyAiInstallResult;
        const origRunWrapper = ui.runAiInstallWrapper;
        const origSendFile = ui.sendNativeFile;
        const origOnSuccess = ui.onAiNodeSuccess;
        const origUpdateUI = ui.updateMonitorUI;

        ui.verifyAiInstallResult = function () { llmVerifyCalls++; return Promise.resolve({ summary: 'mock', decision: 'stop_fail' }); };
        ui.sendNativeFile = function () { return Promise.resolve(); };
        ui.onAiNodeSuccess = function (job, nodeId) { job.nodes[nodeId].status = 'completed'; return Promise.resolve(); };
        ui.updateMonitorUI = function () {};
        ui.runAiInstallWrapper = function (job, nodeId, args) {
            usedArgsHistory.push({ nodeId, args });
            return Promise.resolve({ status: 'installed', installed: true, exit_code: 0, app_name: 'App', app_version: '2.0', file_verified: false, log_tail: null });
        };

        const cacheJob = {
            jobId: 'ai_cache_test',
            fileName: 'setup.exe',
            fileSize: 100,
            runArgs: '/S',
            maxRetries: 2,
            selfHeal: true,
            nodes: {
                'n1': { name: 'Node 1', status: 'queued', attempts: 1, fileDelivered: true, log: [] },
                'n2': { name: 'Node 2', status: 'queued', attempts: 2, currentArgs: '/VERYSILENT /NORESTART', fileDelivered: true, log: [] },
                'n3': { name: 'Node 3', status: 'queued', attempts: 1, fileDelivered: true, log: [] }
            }
        };

        await ui.processAiNode(cacheJob, 'n1');
        assert.strictEqual(llmVerifyCalls, 0, 'LLM must NOT be called when wrapper returns status=installed');
        assert.strictEqual(cacheJob.nodes['n1'].status, 'completed');
        assert.strictEqual(cacheJob.verifiedWorkingArgs, undefined, 'First attempt success should not overwrite verifiedWorkingArgs');

        await ui.processAiNode(cacheJob, 'n2');
        assert.strictEqual(llmVerifyCalls, 0, 'LLM must NOT be called on installed after retry');
        assert.strictEqual(cacheJob.verifiedWorkingArgs, '/VERYSILENT /NORESTART', 'Success on attempts>1 must cache verifiedWorkingArgs');

        await ui.processAiNode(cacheJob, 'n3');
        assert.strictEqual(usedArgsHistory[2].args, '/VERYSILENT /NORESTART', 'Next queued node must reuse job.verifiedWorkingArgs');

        ui.verifyAiInstallResult = origVerify;
        ui.runAiInstallWrapper = origRunWrapper;
        ui.sendNativeFile = origSendFile;
        ui.onAiNodeSuccess = origOnSuccess;
        ui.updateMonitorUI = origUpdateUI;
        console.log('✅ LLM skip on installed & job.verifiedWorkingArgs cache verified');

        // 18. Safe applyAiRemediation (injection blocking + responseid await)
        console.log('\n[Test 18] Testing safe applyAiRemediation (injection blocking + responseid wait)...');
        assert.strictEqual(typeof ui.buildSafeRemediationCommand, 'function');

        // Injection attempts must be blocked
        const inj1 = ui.buildSafeRemediationCommand({ type: 'kill_processes', targets: ['1cv8.exe; calc.exe'] }, true);
        assert.strictEqual(inj1.ok, false);
        assert.strictEqual(inj1.blocked, true);

        const inj2 = ui.buildSafeRemediationCommand({ type: 'stop_service', targets: ['spooler && rd /s /q C:\\'] }, true);
        assert.strictEqual(inj2.ok, false);
        assert.strictEqual(inj2.blocked, true);

        const inj3 = ui.buildSafeRemediationCommand({ type: 'msi_uninstall_guid', targets: ['not-a-guid'] }, true);
        assert.strictEqual(inj3.ok, false);
        assert.strictEqual(inj3.blocked, true);

        const inj4 = ui.buildSafeRemediationCommand({ type: 'msi_uninstall_guid', targets: ['{12345678-1234-1234-1234-1234567890AB} & calc'] }, true);
        assert.strictEqual(inj4.ok, false);
        assert.strictEqual(inj4.blocked, true);

        // Valid actions must pass
        const okKill = ui.buildSafeRemediationCommand({ type: 'kill_processes', targets: ['1cv8.exe', '1cv8c.exe'] }, true);
        assert.strictEqual(okKill.ok, true);
        assert(okKill.cmd.includes('taskkill /F /IM 1cv8.exe /IM 1cv8c.exe'));

        const okSvc = ui.buildSafeRemediationCommand({ type: 'stop_service', targets: ['Spooler'] }, true);
        assert.strictEqual(okSvc.ok, true);
        assert(okSvc.cmd.includes('net stop "Spooler" /y'));

        const okGuid = ui.buildSafeRemediationCommand({ type: 'msi_uninstall_guid', targets: ['{12345678-1234-1234-1234-1234567890AB}'] }, true);
        assert.strictEqual(okGuid.ok, true);
        assert(okGuid.cmd.includes('msiexec /x {12345678-1234-1234-1234-1234567890AB} /qn /norestart'));

        const okClean = ui.buildSafeRemediationCommand({ type: 'clean_temp', targets: [] }, true);
        assert.strictEqual(okClean.ok, true);

        // Test applyAiRemediation blocks raw remediation_cmd and awaits responseid for valid action
        const listeners = [];
        let sentAgentCmds = [];
        const origMeshServerGlobal = global.meshserver;
        const origGetNativeTarget = ui.getNativeTarget;
        ui.getNativeTarget = function () { return { isWindows: true, fullPath: 'C:\\Temp\\app.exe' }; };
        global.meshserver = {
            socket: {
                addEventListener: function (ev, fn) { if (ev === 'message') listeners.push(fn); },
                removeEventListener: function (ev, fn) {
                    const idx = listeners.indexOf(fn);
                    if (idx !== -1) listeners.splice(idx, 1);
                }
            },
            send: function (msg) {
                sentAgentCmds.push(msg);
                if (msg.reply && msg.responseid) {
                    setImmediate(() => {
                        listeners.slice().forEach(fn => fn({
                            data: JSON.stringify({ action: 'runcommands', responseid: msg.responseid, result: 'OK' })
                        }));
                        listeners.slice().forEach(fn => fn({
                            data: JSON.stringify({ action: 'msg', type: 'runcommands', responseid: msg.responseid, result: 'SUCCESS' })
                        }));
                    });
                }
            }
        };

        const remJob = { nodes: { 'n1': { log: [] } } };
        const blockedRaw = await ui.applyAiRemediation(remJob, 'n1', { remediation_cmd: 'rd /s /q C:\\' });
        assert.strictEqual(blockedRaw.blocked, true);
        assert.strictEqual(sentAgentCmds.length, 0, 'Blocked command must NOT be sent to agent');

        const blockedInj = await ui.applyAiRemediation(remJob, 'n1', { remediation_action: { type: 'kill_processes', targets: ['x.exe; calc'] } });
        assert.strictEqual(blockedInj.blocked, true);
        assert.strictEqual(sentAgentCmds.length, 0, 'Injected action must NOT be sent to agent');

        const okRem = await ui.applyAiRemediation(remJob, 'n1', { remediation_action: { type: 'kill_processes', targets: ['msiexec.exe'] } });
        assert.strictEqual(okRem.ok, true);
        assert.strictEqual(sentAgentCmds.length, 1);
        assert.strictEqual(sentAgentCmds[0].reply, true);
        assert(typeof sentAgentCmds[0].responseid === 'string' && sentAgentCmds[0].responseid.startsWith('multideploy-ai-rem-'));
        assert.strictEqual(listeners.length, 0, 'Message listener must be cleaned up after response');

        global.meshserver = origMeshServerGlobal;
        ui.getNativeTarget = origGetNativeTarget;
        console.log('✅ Safe applyAiRemediation (injection blocking + responseid wait) verified');

        // 19. validatePowerShellScript negative tests
        console.log('\n[Test 19] Testing validatePowerShellScript negative cases...');
        assert.strictEqual(validatePowerShellScript('Write-Output "RESULT_JSON:{}"').valid, true);
        assert.strictEqual(validatePowerShellScript('if ($true) { Write-Output "RESULT_JSON:{}"').valid, false, 'Must catch unclosed brace');
        assert.strictEqual(validatePowerShellScript('Write-Output "unclosed RESULT_JSON:{}').valid, false, 'Must catch unclosed quote');
        assert.strictEqual(validatePowerShellScript('Write-Output "RESULT_JSON:{}\x01"').valid, false, 'Must catch broken control char');
        assert.strictEqual(validatePowerShellScript('Write-Output "no marker"').valid, false, 'Must catch missing RESULT_JSON:');
        console.log('✅ validatePowerShellScript catches invalid scripts cleanly');

        // =========================================================================
        // STAGE 2 (v2.7.0) TESTS (Gate 2)
        // =========================================================================

        // 20. Preset & signature cleanup for scripts + buildWindowsScriptWrapperScript validation (< 6000 chars)
        console.log('\n[Test 20] Testing script presets, signatures & buildWindowsScriptWrapperScript...');
        assert.strictEqual(typeof ui.buildWindowsScriptWrapperScript, 'function');
        const sigPs1 = await ui.inspectLocalInstallerSignature({ name: 'check_disk.ps1', size: 120 });
        assert.strictEqual(sigPs1.preset, 'ps1');
        assert.strictEqual(sigPs1.args, '', 'ps1 signature args must be empty (runner supplies -ExecutionPolicy Bypass)');
        assert.strictEqual(sigPs1.mode, 'script');

        const sigBat = await ui.inspectLocalInstallerSignature({ name: 'cleanup.cmd', size: 80 });
        assert.strictEqual(sigBat.preset, 'cmd');
        assert.strictEqual(sigBat.args, '', 'cmd signature args must be empty (runner supplies /d /s /c)');
        assert.strictEqual(sigBat.mode, 'script');

        const sigSh = await ui.inspectLocalInstallerSignature({ name: 'audit.sh', size: 60 });
        assert.strictEqual(sigSh.mode, 'script');
        assert.strictEqual(sigSh.args, '');

        const ps1Wrapper = ui.buildWindowsScriptWrapperScript({
            fullPath: 'C:\\Temp\\audit script.ps1',
            runArgs: '-Target "C:\\1C" -Verbose',
            expectedOutput: 'OK_DONE',
            expectedFile: 'C:\\Temp\\done.flag',
            failOnStderr: true,
            scriptTimeout: 90
        });
        const ps1Val = validatePowerShellScript(ps1Wrapper, { maxCmdLen: 6000 });
        assert.strictEqual(ps1Val.valid, true, 'Script wrapper validation failed: ' + ps1Val.errors.join('; '));
        assert(ps1Val.cmdLength < 6000, 'Script wrapper command length must be < 6000, got ' + ps1Val.cmdLength);
        assert(ps1Wrapper.includes('powershell.exe'), 'ps1 wrapper must invoke powershell.exe');
        assert(ps1Wrapper.includes('-EP Bypass') || ps1Wrapper.includes('-ExecutionPolicy Bypass'), 'ps1 wrapper must use ExecutionPolicy Bypass');
        assert(ps1Wrapper.includes('-Command ') && ps1Wrapper.includes('$ProgressPreference=0') && !ps1Wrapper.includes('-Enc '), 'ps1 wrapper must use -Command (not -Enc) to avoid PowerShell 5.1 CLIXML on Write-Host');
        assert(ps1Wrapper.includes('$h=$p.Handle'), 'ps1 wrapper must cache $p.Handle before WaitForExit so PS 5.1 preserves ExitCode');
        assert(ps1Wrapper.includes('cmd.exe'), 'wrapper must support cmd.exe for .bat/.cmd');
        assert(!ps1Wrapper.includes('saps $f -ArgumentList $a'), 'ps1/cmd must not fall through to generic Start-Process');

        const batWrapper = ui.buildWindowsScriptWrapperScript({
            fullPath: 'C:\\Temp\\fix.bat',
            runArgs: '/arg1',
            scriptTimeout: 60
        });
        const batVal = validatePowerShellScript(batWrapper, { maxCmdLen: 6000 });
        assert.strictEqual(batVal.valid, true, 'Batch wrapper validation failed: ' + batVal.errors.join('; '));
        console.log(`✅ Script presets & buildWindowsScriptWrapperScript verified (cmdLength=${ps1Val.cmdLength} < 6000)`);

        // 21. All 3 Windows execution paths (.ps1 & .bat/.cmd) + runAsUser (0/1)
        console.log('\n[Test 21] Testing .ps1/.bat/.cmd across runAiInstallWrapper, runNativeFile, dispatchNodeDeploy + runAsUser...');
        const listeners21 = [];
        const sent21 = [];
        const origMs21 = global.meshserver;
        global.meshserver = {
            socket: {
                addEventListener: function (ev, fn) { if (ev === 'message') listeners21.push(fn); },
                removeEventListener: function (ev, fn) {
                    const idx = listeners21.indexOf(fn);
                    if (idx !== -1) listeners21.splice(idx, 1);
                }
            },
            send: function (msg) {
                sent21.push(msg);
                if (msg.reply && msg.responseid) {
                    setImmediate(() => {
                        listeners21.slice().forEach(fn => fn({
                            data: JSON.stringify({ action: 'runcommands', responseid: msg.responseid, result: 'OK' })
                        }));
                        let decodedCmdText = msg.cmds || '';
                        if (decodedCmdText.includes('-EncodedCommand ')) {
                            decodedCmdText = Buffer.from(decodedCmdText.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
                        }
                        const m = decodedCmdText.match(/MULTIDEPLOY_RESULT_[a-f0-9]+_/);
                        const out = m
                            ? (m[0] + '0')
                            : 'RESULT_JSON:{"status":"installed","installed":true,"exit_code":0,"app_name":null,"app_version":null,"file_verified":false,"log_tail":"ok"}';
                        listeners21.slice().forEach(fn => fn({
                            data: JSON.stringify({ action: 'msg', type: 'runcommands', responseid: msg.responseid, result: out })
                        }));
                    });
                }
            }
        };

        // 21a: runAiInstallWrapper in script mode with runAsUser=1
        const scriptJob21 = {
            mode: 'script',
            fileName: 'task.ps1',
            destPath: 'C:\\Temp',
            runArgs: '-Param1 val1',
            runAsUser: 1,
            scriptTimeout: 45,
            nodes: { 'n_win': { name: 'WinNode', os: 'Windows 10' } }
        };
        await ui.runAiInstallWrapper(scriptJob21, 'n_win', '-Param1 val1');
        assert.strictEqual(sent21.length, 1);
        assert.strictEqual(sent21[0].runAsUser, 1, 'runAiInstallWrapper must pass runAsUser=1');
        const decodedWrapper21 = Buffer.from(sent21[0].cmds.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
        assert(decodedWrapper21.includes('powershell.exe') && decodedWrapper21.includes('-Param1 val1'));

        // 21b: runNativeFile for .ps1 and .bat with runAsUser=1 and runAsUser=0
        await ui.runNativeFile({ fileName: 'hello.ps1', destPath: 'C:\\Temp', runArgs: '-Flag 1', runAsUser: 1, nodes: { 'n_win': { os: 'Windows 10' } } }, 'n_win');
        assert.strictEqual(sent21[1].runAsUser, 1);
        const decodedNativePs1 = Buffer.from(sent21[1].cmds.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
        assert(decodedNativePs1.includes("Start-Process -FilePath 'powershell.exe'"), 'runNativeFile must invoke powershell.exe for .ps1');
        assert(decodedNativePs1.includes('-Flag 1'));

        await ui.runNativeFile({ fileName: 'hello.bat', destPath: 'C:\\Temp', runArgs: '/y', runAsUser: 0, nodes: { 'n_win': { os: 'Windows 10' } } }, 'n_win');
        assert.strictEqual(sent21[2].runAsUser, 0);
        const decodedNativeBat = Buffer.from(sent21[2].cmds.split('-EncodedCommand ')[1], 'base64').toString('utf16le');
        assert(decodedNativeBat.includes("Start-Process -FilePath 'cmd.exe'") && decodedNativeBat.includes('/d /s /c'), 'runNativeFile must invoke cmd.exe /d /s /c for .bat');

        global.meshserver = origMs21;

        // 21c: dispatchNodeDeploy via /plugin/multideploy/api/deploy
        const deployFilePath = path.join(testDataDir, 'multideploy', 'files', 'test_dispatch_script_ps1');
        fs.mkdirSync(path.dirname(deployFilePath), { recursive: true });
        fs.writeFileSync(deployFilePath, 'Write-Output "hi"');
        const wsSent21 = [];
        mockMeshServer.webserver.wsagents['node//pharmacy_01'] = {
            send: function (raw) { wsSent21.push(JSON.parse(raw)); }
        };
        const deployRes21 = await simulateRequest('POST', '/plugin/multideploy/api/deploy', {
            fileId: 'test_dispatch_script_ps1',
            fileName: 'test_dispatch_script.ps1',
            targets: ['node//pharmacy_01'],
            nodeOS: { 'node//pharmacy_01': 'Windows 10 Pro' },
            runAfter: true,
            runArgs: '-CheckOnly',
            runAsUser: 1
        });
        assert.strictEqual(deployRes21.statusCode, 200);
        assert.strictEqual(wsSent21.length, 1);
        assert.strictEqual(wsSent21[0].runAsUser, 1, 'dispatchNodeDeploy must pass runAsUser=1');
        assert(wsSent21[0].cmds.includes('powershell.exe') && wsSent21[0].cmds.includes('/d /s /c'), 'dispatchNodeDeploy must handle .ps1 and .bat/.cmd via powershell.exe / cmd.exe');
        delete mockMeshServer.webserver.wsagents['node//pharmacy_01'];
        console.log('✅ All 3 script execution paths & runAsUser verified');

        // 22. Script output preservation, expectedOutput failure on exit_code=0, custom RESULT_JSON priority, and 0 webSearch calls on script failure
        console.log('\n[Test 22] Testing script status logic, stdout preservation & 0 webSearch/silent-args on failure...');
        const origSendFile22 = ui.sendNativeFile;
        const origRunWrap22 = ui.runAiInstallWrapper;
        const origOnSuccess22 = ui.onAiNodeSuccess;
        const origUpdateUI22 = ui.updateMonitorUI;
        const origSendAction22 = ui.sendServerAction;

        let webSearchCalls22 = 0;
        let aiVerifyCalls22 = 0;
        ui.sendNativeFile = function () { return Promise.resolve(); };
        ui.onAiNodeSuccess = function (job, nodeId) { job.nodes[nodeId].status = 'completed'; return Promise.resolve(); };
        ui.updateMonitorUI = function () {};
        ui.sendServerAction = function (action, payload) {
            if (action === 'webSearchSilentArgs') {
                webSearchCalls22++;
                return Promise.resolve({ ok: true, results: [] });
            }
            if (action === 'aiChat') {
                aiVerifyCalls22++;
                return Promise.resolve({
                    ok: true,
                    data: { choices: [{ message: { content: JSON.stringify({ summary: 'Ошибка в скрипте', root_cause: 'script_error', decision: 'stop_fail', alternative_args: null, remediation_action: null, recommendation: 'Проверьте логи' }) } }] }
                });
            }
            return origSendAction22.call(ui, action, payload);
        };

        // 22a: Successful script saves stdout in node.scriptOutput with 0 AI calls
        ui.runAiInstallWrapper = function () {
            return Promise.resolve({ status: 'installed', installed: true, exit_code: 0, app_name: null, app_version: null, file_verified: false, log_tail: 'Свободно на диске C: 42 ГБ' });
        };
        const scriptOkJob = {
            jobId: 'scr_ok_22', mode: 'script', fileName: 'disk.ps1', fileSize: 50, runArgs: '', maxRetries: 2, selfHeal: true,
            nodes: { 'n1': { name: 'PC1', status: 'queued', attempts: 1, fileDelivered: true, log: [] } }
        };
        await ui.processAiNode(scriptOkJob, 'n1');
        assert.strictEqual(scriptOkJob.nodes['n1'].status, 'completed');
        assert.strictEqual(scriptOkJob.nodes['n1'].scriptOutput, 'Свободно на диске C: 42 ГБ');
        assert.strictEqual(aiVerifyCalls22, 0, 'Successful script must NOT call LLM');

        // 22b: Failed script (e.g. exit_code=0 but expectedOutput mismatch or exit_code=1) must NOT call webSearchSilentArgs and must NOT retry with /S
        let runWrapperCount22 = 0;
        ui.runAiInstallWrapper = function () {
            runWrapperCount22++;
            return Promise.resolve({ status: 'failed', installed: false, exit_code: 0, app_name: null, app_version: null, file_verified: false, log_tail: 'Unexpected output' });
        };
        const scriptFailJob = {
            jobId: 'scr_fail_22', mode: 'script', fileName: 'check.ps1', fileSize: 50, runArgs: '', expectedOutput: 'ALL_OK', maxRetries: 2, selfHeal: true,
            nodes: { 'n1': { name: 'PC1', status: 'queued', attempts: 1, fileDelivered: true, log: [] } }
        };
        await ui.processAiNode(scriptFailJob, 'n1');
        assert.strictEqual(scriptFailJob.nodes['n1'].status, 'failed');
        assert.strictEqual(webSearchCalls22, 0, 'webSearchSilentArgs must NOT be called in script mode');
        assert.strictEqual(runWrapperCount22, 1, 'Failed script must NOT retry with /S or /VERYSILENT');
        assert.strictEqual(ui.getNextAlternativeSilentArgs('check.ps1', '', 1, { decision: 'retry_new_args', alternative_args: '/S' }, [], null, false, 1, 'script'), null);

        ui.sendNativeFile = origSendFile22;
        ui.runAiInstallWrapper = origRunWrap22;
        ui.onAiNodeSuccess = origOnSuccess22;
        ui.updateMonitorUI = origUpdateUI22;
        ui.sendServerAction = origSendAction22;
        console.log('✅ Script status logic, stdout preservation & 0 webSearch/silent-args verified');

        // 23. Real Linux /bin/sh execution of buildLinuxScriptWrapperCommand
        console.log('\n[Test 23] Testing real /bin/sh execution of Linux script runner...');
        const shDir = path.join(testDataDir, 'sh_tests');
        fs.mkdirSync(shDir, { recursive: true });

        // 23a: Cyrillic stdout + exit_code 0 + expectedOutput match
        const shOkPath = path.join(shDir, 'ok.sh');
        fs.writeFileSync(shOkPath, '#!/bin/sh\necho "Аптека №1: диск OK — кириллица"\nexit 0\n');
        const cmdOk = ui.buildLinuxScriptWrapperCommand({ fullPath: shOkPath, expectedOutput: 'кириллица', scriptTimeout: 10 });
        const outOk = execFileSync('/bin/sh', ['-c', cmdOk], { encoding: 'utf8' });
        const resOk = ui.parseWrapperResultJson(outOk);
        assert.strictEqual(resOk.status, 'installed');
        assert.strictEqual(resOk.installed, true);
        assert.strictEqual(resOk.exit_code, 0);
        assert(resOk.log_tail.includes('Аптека №1: диск OK — кириллица'));

        // 23b: exit_code 0 but expectedOutput mismatch -> failed
        const cmdMismatch = ui.buildLinuxScriptWrapperCommand({ fullPath: shOkPath, expectedOutput: 'MISSING_TOKEN', scriptTimeout: 10 });
        const outMismatch = execFileSync('/bin/sh', ['-c', cmdMismatch], { encoding: 'utf8' });
        const resMismatch = ui.parseWrapperResultJson(outMismatch);
        assert.strictEqual(resMismatch.status, 'failed');
        assert.strictEqual(resMismatch.installed, false);
        assert.strictEqual(resMismatch.exit_code, 0);

        // 23c: Non-zero exit code + stderr -> failed with stderr in log_tail
        const shFailPath = path.join(shDir, 'fail.sh');
        fs.writeFileSync(shFailPath, '#!/bin/sh\necho "step 1"\necho "ошибка доступа" >&2\nexit 5\n');
        const cmdFail = ui.buildLinuxScriptWrapperCommand({ fullPath: shFailPath, scriptTimeout: 10 });
        const outFail = execFileSync('/bin/sh', ['-c', cmdFail], { encoding: 'utf8' });
        const resFail = ui.parseWrapperResultJson(outFail);
        assert.strictEqual(resFail.status, 'failed');
        assert.strictEqual(resFail.installed, false);
        assert.strictEqual(resFail.exit_code, 5);
        assert(resFail.log_tail.includes('[STDERR]') && resFail.log_tail.includes('ошибка доступа'));

        // 23d: Custom RESULT_JSON from script takes priority
        const shCustomPath = path.join(shDir, 'custom.sh');
        fs.writeFileSync(shCustomPath, '#!/bin/sh\necho "pre"\necho \'RESULT_JSON:{"status":"installed","installed":true,"exit_code":0,"app_name":"CustomSh","app_version":"1.2","file_verified":true,"log_tail":"custom ok"}\'\nexit 0\n');
        const cmdCustom = ui.buildLinuxScriptWrapperCommand({ fullPath: shCustomPath, expectedOutput: 'WOULD_FAIL_IF_NOT_CUSTOM', scriptTimeout: 10 });
        const outCustom = execFileSync('/bin/sh', ['-c', cmdCustom], { encoding: 'utf8' });
        const resCustom = ui.parseWrapperResultJson(outCustom);
        assert.strictEqual(resCustom.status, 'installed');
        assert.strictEqual(resCustom.app_name, 'CustomSh');
        assert.strictEqual(resCustom.log_tail, 'custom ok');
        console.log('✅ Real /bin/sh Linux script runner verified (Cyrillic, expectedOutput, exit codes, custom RESULT_JSON)');

        // 24. CSV export with UTF-8 BOM and escaping of ;, ", and multiline output
        console.log('\n[Test 24] Testing CSV export (UTF-8 BOM, ; delimiter, quoting & multiline)...');
        const csvJob = {
            fileName: 'audit.ps1',
            tag: 'audit_ok',
            nodes: {
                'n1': {
                    name: 'Аптека; "Центр"',
                    ip: '10.0.0.15',
                    status: 'completed',
                    exitCode: 0,
                    scriptOutput: 'Строка 1; значение "А"\nСтрока 2',
                    tagAdded: true,
                    attempts: 1
                },
                'n2': {
                    name: 'Аптека 2',
                    ip: '10.0.0.16',
                    status: 'failed',
                    exitCode: 1,
                    scriptOutput: 'Простой вывод',
                    tagAdded: false,
                    attempts: 2
                }
            }
        };
        const csvText = ui.buildExportCsvText(csvJob);
        assert.strictEqual(csvText.charCodeAt(0), 0xFEFF, 'CSV must start with UTF-8 BOM \\uFEFF');
        assert(csvText.includes('Компьютер;IP;Статус;Код выхода;Вывод скрипта;Тег;Попыток'));
        assert(csvText.includes('"Аптека; ""Центр""";10.0.0.15;completed;0;"Строка 1; значение ""А""\nСтрока 2";audit_ok;1'));
        assert(csvText.includes('Аптека 2;10.0.0.16;failed;1;Простой вывод;;2'));
        console.log('✅ CSV export verified');

        // =====================================================================
        // STAGE 3 (v2.8.0) TESTS (Gate 3)
        // =====================================================================

        // 25. Inline script packaging (.ps1 BOM+CRLF, .cmd chcp+CRLF, .sh no-BOM+LF + /bin/sh)
        console.log('\n[Test 25] Testing inline script packaging (.ps1 BOM+CRLF, .cmd chcp+CRLF, .sh LF + /bin/sh)...');
        const ps1Built = ui.buildInlineScriptFileData({
            lang: 'ps1',
            name: 'inline_cyrillic',
            code: 'Write-Output "Аптека №1 — ёЁ"\nWrite-Output $env:MD_NODE_NAME'
        });
        assert.strictEqual(ps1Built.fileName, 'inline_cyrillic.ps1');
        assert.strictEqual(ps1Built.bytes[0], 0xEF, 'Inline .ps1 must start with UTF-8 BOM 0xEF');
        assert.strictEqual(ps1Built.bytes[1], 0xBB, 'Inline .ps1 must start with UTF-8 BOM 0xBB');
        assert.strictEqual(ps1Built.bytes[2], 0xBF, 'Inline .ps1 must start with UTF-8 BOM 0xBF');
        const ps1Text = Buffer.from(ps1Built.bytes.slice(3)).toString('utf8');
        assert(ps1Text.includes('Аптека №1 — ёЁ'), 'Inline .ps1 must preserve Cyrillic');
        assert(ps1Text.includes('\r\n'), 'Inline .ps1 must use CRLF');
        assert(!/(?<!\r)\n/.test(ps1Text), 'Inline .ps1 must not contain bare LF');

        const cmdBuilt = ui.buildInlineScriptFileData({
            lang: 'cmd',
            name: 'test_batch.cmd',
            code: 'echo Аптека №1\r\nexit /b 0',
            addChcp: true
        });
        const cmdText = Buffer.from(cmdBuilt.bytes).toString('utf8');
        assert(cmdText.startsWith('@chcp 65001 >nul\r\n'), 'Inline .cmd must prepend @chcp 65001 >nul with CRLF');

        const shBuilt = ui.buildInlineScriptFileData({
            lang: 'sh',
            name: 'inline_test.sh',
            code: '#!/bin/sh\r\necho "Аптека №1 — ёЁ"\r\nexit 0\r\n'
        });
        assert(!(shBuilt.bytes[0] === 0xEF && shBuilt.bytes[1] === 0xBB && shBuilt.bytes[2] === 0xBF), 'Inline .sh must NOT have UTF-8 BOM');
        assert(!Buffer.from(shBuilt.bytes).includes(0x0d), 'Inline .sh must NOT contain CR (\\r)');
        const inlineShPath = path.join(shDir, shBuilt.fileName);
        fs.writeFileSync(inlineShPath, Buffer.from(shBuilt.bytes));
        const inlineShOut = execFileSync('/bin/sh', [inlineShPath], { encoding: 'utf8' });
        assert(inlineShOut.includes('Аптека №1 — ёЁ'), 'Inline .sh must execute cleanly via /bin/sh');
        console.log('✅ Inline script packaging (.ps1, .cmd, .sh) verified');

        // 26. Server script library CRUD (scripts.json, starter templates, persistence, auth)
        console.log('\n[Test 26] Testing server script library CRUD & auth...');
        const scriptsJsonPath = path.join(testDataDir, 'multideploy', 'scripts.json');
        assert(fs.existsSync(scriptsJsonPath), 'scripts.json must be created automatically on first run');

        function callServerAction(plg, cmd, client) {
            return new Promise((resolve) => {
                let replied = null;
                const cl = client || {
                    user: { name: 'admin' },
                    send: (raw) => { replied = JSON.parse(raw); }
                };
                if (client && !client.send) client.send = (raw) => { replied = JSON.parse(raw); };
                plg.serveraction(Object.assign({ requestId: 'req_' + Date.now() }, cmd), cl);
                setImmediate(() => resolve(replied));
            });
        }

        // Anonymous calls without client.user must be rejected (no reply, no modification)
        const anonReply = await callServerAction(plugin, { pluginaction: 'listScripts' }, { /* no user */ });
        assert.strictEqual(anonReply, null, 'Anonymous listScripts without client.user must be rejected');
        const anonSaveReply = await callServerAction(plugin, {
            pluginaction: 'saveScript',
            script: { name: 'Hack', code: 'evil', lang: 'ps1' }
        }, { user: null });
        assert.strictEqual(anonSaveReply, null, 'Anonymous saveScript without client.user must be rejected');

        // listScripts returns 4 starter templates
        const listRes1 = await callServerAction(plugin, { pluginaction: 'listScripts' });
        assert.strictEqual(listRes1.ok, true);
        assert(listRes1.scripts.length >= 4, 'Starter library must have at least 4 built-in templates');
        assert(listRes1.scripts.some(s => s.fileName === 'audit_disk_ram.ps1'));
        assert(listRes1.scripts.some(s => s.fileName === 'check_restart_service.ps1'));
        assert(listRes1.scripts.some(s => s.fileName === 'clean_temp.ps1'));
        assert(listRes1.scripts.some(s => s.fileName === 'check_host_port_dns.ps1'));

        // saveScript creates a new script in scripts.json
        const saveRes = await callServerAction(plugin, {
            pluginaction: 'saveScript',
            script: { name: 'Тест Аптека', fileName: 'apteka_check', lang: 'ps1', code: 'Write-Output $env:MD_NODE_NAME' }
        });
        assert.strictEqual(saveRes.ok, true);
        assert(saveRes.script && saveRes.script.id);
        assert.strictEqual(saveRes.script.fileName, 'apteka_check.ps1');
        const createdId = saveRes.script.id;

        // Re-instantiate plugin (simulate server restart) and verify persistence
        const pluginRestarted = multideployFactory({
            meshServer: mockMeshServer,
            aiBaseUrl: mockHttp.baseUrl + '/v1',
            aiApiKey: 'test-key'
        });
        const listRes2 = await callServerAction(pluginRestarted, { pluginaction: 'listScripts' });
        assert.strictEqual(listRes2.ok, true);
        const persisted = listRes2.scripts.find(s => s.id === createdId);
        assert(persisted, 'Saved script must survive plugin re-instantiation');
        assert.strictEqual(persisted.name, 'Тест Аптека');

        // deleteScript removes the script from scripts.json
        const delRes = await callServerAction(pluginRestarted, { pluginaction: 'deleteScript', id: createdId });
        assert.strictEqual(delRes.ok, true);
        const listRes3 = await callServerAction(pluginRestarted, { pluginaction: 'listScripts' });
        assert(!listRes3.scripts.some(s => s.id === createdId), 'Deleted script must be removed from scripts.json');
        console.log('✅ Server script library CRUD, persistence & auth verified');

        // 27. Context variables MD_NODE_NAME & MD_NODE_IP with special characters (no injection)
        console.log('\n[Test 27] Testing MD_NODE_NAME & MD_NODE_IP escaping & injection safety...');
        const trickyName = "Аптека '1' \"Центр\" $(calc) `n";
        const trickyIp = '10.20.30.40';
        const psEnvWrapper = ui.buildWindowsScriptWrapperScript({
            fullPath: 'C:\\Temp\\check.ps1',
            runArgs: '',
            scriptTimeout: 60,
            nodeName: trickyName,
            nodeIp: trickyIp
        });
        const psEnvVal = validatePowerShellScript(psEnvWrapper);
        assert.strictEqual(psEnvVal.valid, true, 'PS wrapper with tricky MD_NODE_NAME failed validation: ' + psEnvVal.errors.join('; '));
        assert(psEnvWrapper.includes('$env:MD_NODE_NAME='), 'PS wrapper must set $env:MD_NODE_NAME');
        assert(psEnvWrapper.includes('$env:MD_NODE_IP='), 'PS wrapper must set $env:MD_NODE_IP');
        const b64Match = psEnvWrapper.match(/\$env:MD_NODE_NAME=\$u\.GetString\(\[Convert\]::FromBase64String\('([^']+)'\)\)/);
        assert(b64Match, 'MD_NODE_NAME must be safely Base64-decoded in PowerShell');
        assert.strictEqual(Buffer.from(b64Match[1], 'base64').toString('utf8'), trickyName);

        // Verify Linux wrapper with the exact same tricky MD_NODE_NAME via real /bin/sh
        const shEnvPath = path.join(shDir, 'env_check.sh');
        fs.writeFileSync(shEnvPath, '#!/bin/sh\nprintf "NAME=%s|IP=%s\\n" "$MD_NODE_NAME" "$MD_NODE_IP"\n');
        const cmdEnvLinux = ui.buildLinuxScriptWrapperCommand({
            fullPath: shEnvPath,
            scriptTimeout: 10,
            nodeName: trickyName,
            nodeIp: trickyIp
        });
        const outEnvLinux = execFileSync('/bin/sh', ['-c', cmdEnvLinux], { encoding: 'utf8' });
        const resEnvLinux = ui.parseWrapperResultJson(outEnvLinux);
        assert.strictEqual(resEnvLinux.status, 'installed');
        assert(resEnvLinux.log_tail.includes('NAME=' + trickyName + '|IP=' + trickyIp), 'Linux script must receive exact uncorrupted MD_NODE_NAME and MD_NODE_IP');
        console.log('✅ MD_NODE_NAME & MD_NODE_IP escaping & injection safety verified');

        // 28. Stage 4: .zip distribution parser, path traversal guard & Zip wrapper validation
        console.log('\n[Test 28] Testing .zip Central Directory parser, entryPoint traversal guard & Zip wrapper...');
        function buildInMemoryZip(entries) {
            const localChunks = [];
            const cdChunks = [];
            let offset = 0;
            for (const entry of entries) {
                const nameBuf = Buffer.from(entry.name, 'utf8');
                const dataBuf = Buffer.from(entry.content || '', 'utf8');
                const lfh = Buffer.alloc(30 + nameBuf.length);
                lfh.writeUInt32LE(0x04034b50, 0);
                lfh.writeUInt16LE(20, 4);
                lfh.writeUInt16LE(0x0800, 6);
                lfh.writeUInt16LE(0, 8);
                lfh.writeUInt32LE(dataBuf.length, 18);
                lfh.writeUInt32LE(dataBuf.length, 22);
                lfh.writeUInt16LE(nameBuf.length, 26);
                lfh.writeUInt16LE(0, 28);
                nameBuf.copy(lfh, 30);
                localChunks.push(lfh, dataBuf);

                const cdh = Buffer.alloc(46 + nameBuf.length);
                cdh.writeUInt32LE(0x02014b50, 0);
                cdh.writeUInt16LE(20, 4);
                cdh.writeUInt16LE(20, 6);
                cdh.writeUInt16LE(0x0800, 8);
                cdh.writeUInt16LE(0, 10);
                cdh.writeUInt32LE(dataBuf.length, 20);
                cdh.writeUInt32LE(dataBuf.length, 24);
                cdh.writeUInt16LE(nameBuf.length, 28);
                cdh.writeUInt16LE(0, 30);
                cdh.writeUInt16LE(0, 32);
                cdh.writeUInt32LE(offset, 42);
                nameBuf.copy(cdh, 46);
                cdChunks.push(cdh);

                offset += lfh.length + dataBuf.length;
            }
            const cdBuf = Buffer.concat(cdChunks);
            const eocd = Buffer.alloc(22);
            eocd.writeUInt32LE(0x06054b50, 0);
            eocd.writeUInt16LE(entries.length, 8);
            eocd.writeUInt16LE(entries.length, 10);
            eocd.writeUInt32LE(cdBuf.length, 12);
            eocd.writeUInt32LE(offset, 16);
            return Buffer.concat([...localChunks, cdBuf, eocd]);
        }

        const testZipBuf = buildInMemoryZip([
            { name: '1c/setup.exe', content: 'MZ' },
            { name: 'install.ps1', content: 'Write-Output ok' },
            { name: 'sub/пакет.msi', content: 'MSI' },
            { name: 'readme.txt', content: 'hello' },
            { name: '../evil.exe', content: 'bad' }
        ]);
        const parsedZip = ui.parseZipEntries(testZipBuf);
        assert.strictEqual(parsedZip.ok, true);
        assert.deepStrictEqual(parsedZip.executables, ['1c/setup.exe', 'install.ps1', 'sub/пакет.msi']);
        assert.strictEqual(ui.validateZipEntryPoint('../../cmd.exe').ok, false, 'Path traversal entryPoint must be rejected');
        assert.throws(() => {
            ui.buildWindowsZipWrapperScript({ fullPath: 'C:\\Temp\\pkg.zip', entryPoint: '../../cmd.exe' });
        }, /Path Traversal/i);
        const zipPsScript = ui.buildWindowsZipWrapperScript({
            fullPath: 'C:\\Temp\\1c_pkg.zip',
            entryPoint: '1c/setup.exe',
            runArgs: '/S',
            expectedName: '1C',
            expectedVersion: '8.3.25'
        });
        const zipPsVal = validatePowerShellScript(zipPsScript);
        assert.strictEqual(zipPsVal.valid, true, 'ZIP wrapper failed validation: ' + zipPsVal.errors.join('; '));
        assert(zipPsVal.cmdLength < 7500, 'ZIP wrapper command must be < 7500 chars, got ' + zipPsVal.cmdLength);
        assert(zipPsScript.includes('ExtractToDirectory') && zipPsScript.includes('1c\\setup.exe') && zipPsScript.includes('rm $xd -Recurse'));
        console.log(`✅ .zip parser, traversal guard & Zip wrapper verified (cmdLength=${zipPsVal.cmdLength} < 7500)`);

        // 29. Stage 4: Pre-flight checks (already_installed, low_disk, blocking_processes skip)
        console.log('\n[Test 29] Testing Pre-flight checks before file transfer...');
        const pfScript = ui.buildWindowsPreflightScript({
            expectedName: '1C:Enterprise',
            expectedVersion: '8.3.25',
            upgradeMode: false,
            destPath: 'C:\\Temp',
            requiredBytes: 500 * 1024 * 1024,
            blockingProcesses: ['1cv8.exe', '1cv8c.exe'],
            blockingProcessMode: 'skip'
        });
        const pfVal = validatePowerShellScript(pfScript);
        assert.strictEqual(pfVal.valid, true, 'Preflight script failed validation: ' + pfVal.errors.join('; '));

        const origSendNative = ui.sendNativeFile;
        const origRunPreflight = ui.runAiPreflightCheck;
        const origSendServerAction = ui.sendServerAction;
        const origCleanRemote = ui.cleanRemoteFile;
        let pfTransferCount = 0;
        let pfTagAdded = false;
        ui.sendNativeFile = async () => { pfTransferCount++; };
        ui.cleanRemoteFile = async () => {};
        ui.sendServerAction = async (act, data) => {
            if (act === 'addTag') { pfTagAdded = true; return { ok: true }; }
            return { ok: true };
        };

        // Case A: already_installed -> 0 bytes transferred, completed + tag
        ui.runAiPreflightCheck = async () => ({
            already_installed: true, app_name: '1C:Enterprise', app_version: '8.3.25',
            free_bytes: 10e9, required_bytes: 5e8, low_disk: false, blocking_running: [], blocking_killed: []
        });
        const pfJobA = {
            jobId: 'pf_a', isAiAgent: true, mode: 'install', fileName: 'setup.exe', fileSize: 1024,
            destPath: 'C:\\Temp', expectedName: '1C:Enterprise', expectedVersion: '8.3.25',
            tag: '1C_ok', autoClean: true, preflightEnabled: true, upgradeMode: false,
            nodes: { n1: { nodeId: 'n1', name: 'PC1', os: 'Windows', status: 'queued', attempts: 1, log: [] } }
        };
        await ui.processAiNode(pfJobA, 'n1');
        assert.strictEqual(pfTransferCount, 0, 'Already installed must skip file transfer');
        assert.strictEqual(pfJobA.nodes.n1.status, 'completed');
        assert.strictEqual(pfTagAdded, true, 'Tag must be added when already_installed');

        // Case B: low_disk -> 0 bytes transferred, failed
        ui.runAiPreflightCheck = async () => ({
            already_installed: false, low_disk: true, free_bytes: 1024, required_bytes: 5e8, blocking_running: []
        });
        const pfJobB = {
            jobId: 'pf_b', isAiAgent: true, mode: 'install', fileName: 'setup.exe', fileSize: 1024,
            destPath: 'C:\\Temp', preflightEnabled: true,
            nodes: { n2: { nodeId: 'n2', name: 'PC2', os: 'Windows', status: 'queued', attempts: 1, log: [] } }
        };
        await ui.processAiNode(pfJobB, 'n2');
        assert.strictEqual(pfTransferCount, 0, 'Low disk must stop before file transfer');
        assert.strictEqual(pfJobB.nodes.n2.status, 'failed');

        // Case C: blocking_running in skip mode -> 0 bytes transferred, skipped
        ui.runAiPreflightCheck = async () => ({
            already_installed: false, low_disk: false, blocking_running: ['1cv8']
        });
        const pfJobC = {
            jobId: 'pf_c', isAiAgent: true, mode: 'install', fileName: 'setup.exe', fileSize: 1024,
            destPath: 'C:\\Temp', preflightEnabled: true, blockingProcesses: ['1cv8.exe'], blockingProcessMode: 'skip',
            nodes: { n3: { nodeId: 'n3', name: 'PC3', os: 'Windows', status: 'queued', attempts: 1, log: [] } }
        };
        await ui.processAiNode(pfJobC, 'n3');
        assert.strictEqual(pfTransferCount, 0, 'Blocking process (skip) must stop before file transfer');
        assert.strictEqual(pfJobC.nodes.n3.status, 'skipped');

        ui.sendNativeFile = origSendNative;
        ui.runAiPreflightCheck = origRunPreflight;
        ui.sendServerAction = origSendServerAction;
        ui.cleanRemoteFile = origCleanRemote;
        console.log('✅ Pre-flight checks (already_installed, low_disk, blocking_processes) verified');

        // 30. Stage 4: Canary Rollout (pause on 100% canary fail, auto-continue on canary success)
        console.log('\n[Test 30] Testing Canary Rollout (canaryCount=2 on 6 nodes)...');
        const origProcessAiNode = ui.processAiNode;
        const origStoreHist = ui.storeNativeHistory;
        const origGenReport = ui.generateAiReport;
        ui.storeNativeHistory = () => {};
        ui.generateAiReport = () => {};

        function makeCanaryJob(id) {
            const nodes = {};
            for (let i = 1; i <= 6; i++) {
                nodes['c' + i] = { nodeId: 'c' + i, name: 'PC' + i, os: 'Windows', status: 'queued', attempts: 1, log: [] };
            }
            return {
                jobId: id, isAiAgent: true, mode: 'install', fileName: 'app.exe', fileSize: 100,
                runArgs: '/S', canaryCount: 2, maxConcurrent: 2, activeTransfers: 0, totalCount: 6,
                status: 'in_progress', cancelled: false, nodes
            };
        }

        // Case A: first 2 canary nodes fail -> job pauses as paused_canary, remaining 4 stay queued
        const canaryProcessedFail = [];
        ui.processAiNode = async (job, nodeId) => {
            canaryProcessedFail.push(nodeId);
            job.nodes[nodeId].status = 'failed';
        };
        const cJobFail = makeCanaryJob('canary_fail');
        ui.startAiDeploymentExecution(cJobFail);
        await new Promise(r => setTimeout(r, 40));
        assert.strictEqual(cJobFail.status, 'paused_canary', 'Job must pause in paused_canary when all canary nodes fail');
        assert.deepStrictEqual(canaryProcessedFail, ['c1', 'c2'], 'Only first 2 canary nodes must run');
        assert.strictEqual(cJobFail.nodes.c3.status, 'queued');
        assert.strictEqual(cJobFail.nodes.c6.status, 'queued');

        // Case B: canary succeeds & sets verifiedWorkingArgs -> automatically rolls out remaining 4 nodes
        const canaryProcessedOk = [];
        const argsSeen = {};
        ui.processAiNode = async (job, nodeId) => {
            canaryProcessedOk.push(nodeId);
            argsSeen[nodeId] = job.verifiedWorkingArgs || job.runArgs;
            if (nodeId === 'c1') {
                job.verifiedWorkingArgs = '/VERYSILENT';
            }
            job.nodes[nodeId].status = 'completed';
        };
        const cJobOk = makeCanaryJob('canary_ok');
        ui.startAiDeploymentExecution(cJobOk);
        await new Promise(r => setTimeout(r, 60));
        assert.strictEqual(cJobOk.status, 'completed', 'Job must complete all 6 nodes when canary succeeds');
        assert.strictEqual(canaryProcessedOk.length, 6, 'All 6 nodes must be processed');
        assert.strictEqual(argsSeen.c3, '/VERYSILENT', 'Remaining nodes must inherit verifiedWorkingArgs from canary');
        assert.strictEqual(argsSeen.c6, '/VERYSILENT');

        ui.processAiNode = origProcessAiNode;
        ui.storeNativeHistory = origStoreHist;
        ui.generateAiReport = origGenReport;
        console.log('✅ Canary Rollout (paused_canary & auto-rollout) verified');

        // 31. Gate 5 Security: requireAdminAuth on /api/*, fileId traversal guard, report node.token check
        console.log('\n[Test 31] Testing HTTP API security, fileId traversal guard & report token...');
        const protectedRoutes = [
            ['GET', '/plugin/multideploy/api/nodes'],
            ['POST', '/plugin/multideploy/api/upload'],
            ['POST', '/plugin/multideploy/api/deploy'],
            ['GET', '/plugin/multideploy/api/job/job_123'],
            ['GET', '/plugin/multideploy/api/jobs'],
            ['POST', '/plugin/multideploy/api/cancel/job_123'],
            ['POST', '/plugin/multideploy/api/retry/job_123'],
            ['GET', '/plugin/multideploy/api/settings'],
            ['POST', '/plugin/multideploy/api/settings'],
            ['POST', '/plugin/multideploy/api/ai-chat'],
            ['POST', '/plugin/multideploy/api/ai-test'],
            ['POST', '/plugin/multideploy/api/add-tag']
        ];
        for (const [m, r] of protectedRoutes) {
            const unauth = await simulateRequest(m, r, {}, {}, { unauthenticated: true });
            assert(unauth.statusCode === 401 || unauth.statusCode === 403, `Expected 401/403 for unauthenticated ${m} ${r}, got ${unauth.statusCode}`);
        }

        // Issue apiToken via serveraction and verify X-MultiDeploy-Token access
        let issuedApiToken = null;
        const tokenClient = {
            user: { _id: 'user//admin' },
            ws: {
                readyState: 1,
                send: function (raw) {
                    const msg = JSON.parse(raw);
                    if (msg.apiToken) issuedApiToken = msg.apiToken;
                }
            }
        };
        plugin.serveraction({ pluginaction: 'getApiToken', requestId: 'tok_1' }, tokenClient);
        assert(issuedApiToken && issuedApiToken.length >= 32, 'apiToken must be issued');

        const tokenAuthRes = await simulateRequest('GET', '/plugin/multideploy/api/settings', null, {}, {
            unauthenticated: true,
            headers: { 'x-multideploy-token': issuedApiToken }
        });
        assert.strictEqual(tokenAuthRes.statusCode, 200, 'Valid X-MultiDeploy-Token must be accepted');

        // Path traversal in fileId
        const badUpload = await simulateRequest('POST', '/plugin/multideploy/api/upload', {
            fileId: '../secret',
            chunkIndex: 0,
            totalChunks: 1,
            chunkData: Buffer.from('evil').toString('base64')
        });
        assert.strictEqual(badUpload.statusCode, 400, 'fileId="../secret" must return 400');

        const badDeploy = await simulateRequest('POST', '/plugin/multideploy/api/deploy', {
            fileId: '../secret',
            fileName: 'evil.exe',
            targets: ['node//pharmacy_01']
        });
        assert.strictEqual(badDeploy.statusCode, 400, 'deploy with fileId="../secret" must return 400');

        // Report with invalid/empty token
        const badReportEmpty = await simulateRequest('POST', '/plugin/multideploy/report', {
            job: 'job_nonexistent', node: 'node//pharmacy_01', status: 'completed'
        }, {}, { unauthenticated: true });
        assert(badReportEmpty.statusCode === 403 || badReportEmpty.statusCode === 404);
        console.log('✅ HTTP API security, fileId guard & token auth verified');

        // 32. Gate 5 Server Orchestrator: upload SHA-256 -> 5 mock agents (maxConcurrent=2) -> browser disconnect -> completion, tags, history, file cleanup
        console.log('\n[Test 32] Testing Server Orchestrator (SHA-256, maxConcurrent=2, browser disconnect, cleanup)...');
        const crypto = require('crypto');
        const pkgContent = Buffer.from('MZ-SERVER-ORCH-TEST-BINARY-1234567890');
        const pkgSha256 = crypto.createHash('sha256').update(pkgContent).digest('hex');

        const badShaUpload = await simulateRequest('POST', '/plugin/multideploy/api/upload', {
            fileId: 'pkg_bad_sha',
            chunkIndex: 0,
            totalChunks: 1,
            chunkData: pkgContent.toString('base64'),
            expectedSha256: '0000000000000000000000000000000000000000000000000000000000000000'
        });
        assert.strictEqual(badShaUpload.statusCode, 400, 'SHA-256 mismatch must return 400');

        const goodUpload = await simulateRequest('POST', '/plugin/multideploy/api/upload', {
            fileId: 'pkg_orch_test',
            chunkIndex: 0,
            totalChunks: 1,
            chunkData: pkgContent.toString('base64'),
            expectedSha256: pkgSha256
        });
        assert.strictEqual(goodUpload.statusCode, 200);
        assert.strictEqual(goodUpload.body.sha256, pkgSha256);

        const uploadedFilePath = path.join(testDataDir, 'multideploy', 'files', 'pkg_orch_test');
        assert.strictEqual(fs.existsSync(uploadedFilePath), true, 'Uploaded file must exist before deploy');

        const orchNodeIds = [];
        const sentCommandsByNode = {};
        for (let i = 1; i <= 5; i++) {
            const nid = `node//orch_${i}`;
            orchNodeIds.push(nid);
            testNodesDb[nid] = { _id: nid, name: `OrchPC-${i}`, meshid: 'mesh//test', os: 'Windows 10', tags: [] };
            mockMeshServer.webserver.wsagents[nid] = {
                dbNodeKey: nid,
                remoteAddress: `10.0.0.${i}`,
                node: testNodesDb[nid],
                send: function (raw) {
                    sentCommandsByNode[nid] = JSON.parse(raw);
                }
            };
        }

        const deployRes = await simulateRequest('POST', '/plugin/multideploy/api/deploy', {
            fileId: 'pkg_orch_test',
            fileName: 'setup.exe',
            targets: orchNodeIds,
            maxConcurrent: 2,
            runAfter: true,
            runArgs: '/S',
            tag: 'Orch_v3_OK'
        });
        assert.strictEqual(deployRes.statusCode, 200);
        const orchJobId = deployRes.body.jobId;
        // Initially only 2 agents should be dispatched (maxConcurrent = 2)
        assert.strictEqual(Object.keys(sentCommandsByNode).length, 2, 'Only 2 nodes must be dispatched initially with maxConcurrent=2');

        // Simulate browser socket disconnect
        tokenClient.ws.readyState = 3;

        // Test wrong token on /report before completing
        const firstDispatchedNid = Object.keys(sentCommandsByNode)[0];
        const wrongTokenReport = await simulateRequest('POST', '/plugin/multideploy/report', {
            job: orchJobId,
            node: firstDispatchedNid,
            token: 'wrong-token-123',
            status: 'completed',
            exitCode: 0
        }, {}, { unauthenticated: true });
        assert.strictEqual(wrongTokenReport.statusCode, 403, '/report with wrong token must return 403');

        // Process all 5 nodes as they get dispatched
        const completedOrchNodes = new Set();
        while (completedOrchNodes.size < 5) {
            const pendingNids = Object.keys(sentCommandsByNode).filter(n => !completedOrchNodes.has(n));
            assert(pendingNids.length > 0, 'Expected next queued node to be dispatched');
            for (const nid of pendingNids) {
                const cmdStr = sentCommandsByNode[nid].cmds;
                const tokMatch = cmdStr.match(/token=([a-f0-9]+)/);
                assert(tokMatch, 'Download URL must contain node token');
                const nodeToken = tokMatch[1];

                // Agent downloads file via /dl
                const dlRes = await simulateRequest('GET', '/plugin/multideploy/dl', null, {
                    job: orchJobId, node: nid, token: nodeToken
                }, { unauthenticated: true });
                assert.strictEqual(dlRes.statusCode, 200);
                assert.strictEqual(dlRes.body.toString('utf8'), pkgContent.toString('utf8'));

                // Agent reports completion via /report
                const repRes = await simulateRequest('POST', '/plugin/multideploy/report', {
                    job: orchJobId, node: nid, token: nodeToken, status: 'completed', exitCode: 0
                }, {}, { unauthenticated: true });
                assert.strictEqual(repRes.statusCode, 200);
                completedOrchNodes.add(nid);
            }
        }

        // Verify all 5 nodes tagged in DB, history.json written, and file deleted
        for (const nid of orchNodeIds) {
            assert(testNodesDb[nid].tags.includes('Orch_v3_OK'), `Node ${nid} must have tag Orch_v3_OK`);
        }
        const histFile = path.join(testDataDir, 'multideploy', 'history.json');
        assert.strictEqual(fs.existsSync(histFile), true, 'history.json must exist');
        const histData = JSON.parse(fs.readFileSync(histFile, 'utf8'));
        const finishedOrchJob = histData.find(j => j.jobId === orchJobId);
        assert(finishedOrchJob && finishedOrchJob.status === 'completed', 'Job must be completed in history.json');
        assert.strictEqual(fs.existsSync(uploadedFilePath), false, 'Uploaded file must be cleaned up after job completion');
        console.log('✅ Server Orchestrator (SHA-256, maxConcurrent=2, DB tags, history.json, file cleanup) verified');

        // 33. Gate 5 Offline Queue + Server Restart + hook_agentCoreIsStable
        console.log('\n[Test 33] Testing Offline Queue (waitOfflineHours=24), active_jobs.json restart & hook_agentCoreIsStable...');
        const offContent = Buffer.from('OFFLINE-QUEUE-PACKAGE');
        await simulateRequest('POST', '/plugin/multideploy/api/upload', {
            fileId: 'pkg_offline_test',
            chunkIndex: 0,
            totalChunks: 1,
            chunkData: offContent.toString('base64')
        });

        testNodesDb['node//on_1'] = { _id: 'node//on_1', name: 'OnlinePC', meshid: 'mesh//test', os: 'Windows 10', tags: [] };
        testNodesDb['node//off_2'] = { _id: 'node//off_2', name: 'OfflinePC', meshid: 'mesh//test', os: 'Windows 10', tags: [] };
        let on1Cmd = null;
        mockMeshServer.webserver.wsagents['node//on_1'] = {
            dbNodeKey: 'node//on_1',
            remoteAddress: '10.0.1.1',
            node: testNodesDb['node//on_1'],
            send: function (raw) { on1Cmd = JSON.parse(raw); }
        };
        delete mockMeshServer.webserver.wsagents['node//off_2'];

        const offDeployRes = await simulateRequest('POST', '/plugin/multideploy/api/deploy', {
            fileId: 'pkg_offline_test',
            fileName: 'offline_app.exe',
            targets: ['node//on_1', 'node//off_2'],
            waitOfflineHours: 24,
            tag: 'Offline_Delivered'
        });
        assert.strictEqual(offDeployRes.statusCode, 200);
        const offJobId = offDeployRes.body.jobId;
        assert.strictEqual(offDeployRes.body.job.nodes['node//off_2'].status, 'waiting_online');
        assert(on1Cmd, 'Online node must be dispatched immediately');

        // Complete online node
        const on1Token = on1Cmd.cmds.match(/token=([a-f0-9]+)/)[1];
        await simulateRequest('POST', '/plugin/multideploy/report', {
            job: offJobId, node: 'node//on_1', token: on1Token, status: 'completed', exitCode: 0
        }, {}, { unauthenticated: true });
        assert(testNodesDb['node//on_1'].tags.includes('Offline_Delivered'));

        // Verify active_jobs.json persists waiting job and file is NOT deleted yet
        const activeJobsPath = path.join(testDataDir, 'multideploy', 'active_jobs.json');
        const offFilePath = path.join(testDataDir, 'multideploy', 'files', 'pkg_offline_test');
        assert.strictEqual(fs.existsSync(activeJobsPath), true, 'active_jobs.json must exist');
        assert.strictEqual(fs.existsSync(offFilePath), true, 'Package file must remain while waiting_online node exists');
        const savedActive = JSON.parse(fs.readFileSync(activeJobsPath, 'utf8'));
        assert(savedActive[offJobId], 'Job must be persisted in active_jobs.json');

        // Simulate MeshCentral server restart: create a brand new plugin instance on same datapath
        const routes2 = { get: {}, post: {} };
        const mockMeshServer2 = {
            datapath: testDataDir,
            db: mockMeshServer.db,
            DispatchEvent: mockMeshServer.DispatchEvent,
            webserver: { wsagents: {} }
        };
        const plugin2 = multideployFactory({ meshServer: mockMeshServer2 });
        plugin2.hook_setupHttpHandlers({
            app: {
                get: (r, h) => { routes2.get[r] = h; },
                post: (r, h) => { routes2.post[r] = h; }
            }
        });

        // Now node//off_2 comes online and fires hook_agentCoreIsStable
        let off2Cmd = null;
        mockMeshServer2.webserver.wsagents['node//off_2'] = {
            dbNodeKey: 'node//off_2',
            remoteAddress: '10.0.1.2',
            node: testNodesDb['node//off_2'],
            send: function (raw) { off2Cmd = JSON.parse(raw); }
        };
        plugin2.hook_agentCoreIsStable({ dbNodeKey: 'node//off_2' });
        assert(off2Cmd, 'hook_agentCoreIsStable must automatically dispatch waiting job to node//off_2');

        const off2Token = off2Cmd.cmds.match(/token=([a-f0-9]+)/)[1];
        // Simulate agent downloading from plugin2 and reporting to plugin2
        await new Promise((resolve) => {
            const dlHandler = routes2.get['/plugin/multideploy/dl'];
            const chunks = [];
            dlHandler({
                headers: {}, params: {}, query: { job: offJobId, node: 'node//off_2', token: off2Token }
            }, {
                status: () => ({ send: resolve }),
                writeHead: () => {},
                write: (c) => chunks.push(c),
                end: (c) => { if (c) chunks.push(c); resolve(); },
                on: () => {}, once: () => {}, emit: () => {}
            });
        });

        await new Promise((resolve) => {
            const repHandler = routes2.post['/plugin/multideploy/report'];
            const body = JSON.stringify({ job: offJobId, node: 'node//off_2', token: off2Token, status: 'completed', exitCode: 0 });
            repHandler({
                headers: {}, params: {}, query: {},
                on: (ev, cb) => { if (ev === 'data') cb(Buffer.from(body)); if (ev === 'end') cb(); }
            }, {
                status: () => ({ json: resolve }),
                json: resolve
            });
        });

        assert(testNodesDb['node//off_2'].tags.includes('Offline_Delivered'), 'Offline node must receive tag after delivery');
        assert.strictEqual(fs.existsSync(offFilePath), false, 'Package file must be cleaned up after offline node completes');
        const activeAfter = JSON.parse(fs.readFileSync(activeJobsPath, 'utf8'));
        assert.strictEqual(activeAfter[offJobId], undefined, 'Completed job must be removed from active_jobs.json');
        console.log('✅ Offline Queue, active_jobs.json persistence & hook_agentCoreIsStable verified');

        // 34. Windows PowerShell 5.1 regression tests (Invoke-History 'r' alias, -LP, 0L, IndexOf, CLIXML, scripts.json migration)
        console.log('\n[Test 34] Testing Windows PowerShell 5.1 compatibility & regression guards...');
        assert.strictEqual(validatePowerShellScript('function r($x){$x}; RESULT_JSON:{}').valid, false, 'Must reject function r (Invoke-History alias collision)');
        assert.strictEqual(validatePowerShellScript('Test-Path -LP $f; RESULT_JSON:{}').valid, false, 'Must reject PS6+ -LP parameter alias');
        assert.strictEqual(validatePowerShellScript('$n = 0L; RESULT_JSON:{}').valid, false, 'Must reject PS6.2+ 0L numeric suffix');
        assert.strictEqual(validatePowerShellScript('$s.IndexOf($eo, 5); RESULT_JSON:{}').valid, false, 'Must reject ambiguous .IndexOf($eo, 5)');

        // Verify all 4 built-in PowerShell templates pass PS 5.1 compatibility validator
        let listRes34 = null;
        plugin.serveraction({ pluginaction: 'listScripts', requestId: 'req_34_list' }, {
            user: { _id: 'user//admin', siteadmin: -1 },
            ws: { send: (s) => { listRes34 = JSON.parse(s); } }
        });
        assert(listRes34 && listRes34.ok && Array.isArray(listRes34.scripts));
        listRes34.scripts.filter(s => s.lang === 'ps1').forEach(s => {
            const v = validatePowerShellScript(s.code, { requireResultJson: false, maxCmdLen: 20000 });
            assert.strictEqual(v.valid, true, `Built-in template ${s.id} failed PS 5.1 check: ${v.errors.join('; ')}`);
        });

        // Verify scripts.json auto-migration repairs unmodified builtin_clean_temp containing old '0L'
        const scriptsJsonPath34 = path.join(testDataDir, 'multideploy', 'scripts.json');
        const oldScripts = JSON.parse(fs.readFileSync(scriptsJsonPath34, 'utf8'));
        const cleanTpl = oldScripts.find(s => s.id === 'builtin_clean_temp');
        cleanTpl.code = cleanTpl.code.replace('[int64]$freedBytes = 0', '$freedBytes = 0L');
        cleanTpl.updatedAt = 0;
        fs.writeFileSync(scriptsJsonPath34, JSON.stringify(oldScripts, null, 2), 'utf8');
        multideployFactory({ meshServer: mockMeshServer2 });
        const migratedScripts = JSON.parse(fs.readFileSync(scriptsJsonPath34, 'utf8'));
        assert(!migratedScripts.find(s => s.id === 'builtin_clean_temp').code.includes('0L'), 'Unmodified builtin_clean_temp must auto-migrate away from 0L');

        // Verify CLIXML stripping in runAiInstallWrapper fallback
        const origMs34 = global.meshserver;
        const listeners34 = [];
        global.meshserver = {
            socket: {
                addEventListener: (ev, fn) => { if (ev === 'message') listeners34.push(fn); },
                removeEventListener: (ev, fn) => { const idx = listeners34.indexOf(fn); if (idx !== -1) listeners34.splice(idx, 1); }
            },
            send: (msg) => {
                setImmediate(() => {
                    listeners34.slice().forEach(fn => fn({ data: JSON.stringify({ action: 'runcommands', responseid: msg.responseid, result: 'OK' }) }));
                    const clixmlErr = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Ошибка запуска_x000D__x000A_</S></Objs>';
                    listeners34.slice().forEach(fn => fn({ data: JSON.stringify({ action: 'msg', type: 'runcommands', responseid: msg.responseid, result: clixmlErr }) }));
                });
            }
        };
        const clixmlRes = await ui.runAiInstallWrapper({
            mode: 'script',
            fileName: 't.ps1',
            destPath: 'C:\\Temp',
            nodes: { 'n_cli': { name: 'Kropotkin', os: 'Windows 10' } }
        }, 'n_cli', '');
        global.meshserver = origMs34;
        assert.strictEqual(clixmlRes.status, 'failed');
        assert(clixmlRes.log_tail.includes('Ошибка запуска') && !clixmlRes.log_tail.includes('<Objs') && !clixmlRes.log_tail.includes('_x000D_'), 'CLIXML tags must be stripped cleanly');
        console.log('✅ Windows PowerShell 5.1 compatibility, alias guard, template migration & CLIXML stripping verified');

        // 35. Regression test: setAiMode('script') clears '/qn /norestart' and CLIXML in parsed.log_tail is cleaned
        console.log('\n[Test 35] Testing setAiMode("script") arg cleanup & parsed.log_tail CLIXML cleanup...');
        const origGetEl35 = global.document.getElementById;
        const mockArgsEl35 = { value: '/qn /norestart', dataset: {}, placeholder: '' };
        const mockPresetEl35 = { value: 'msi' };
        global.document.getElementById = function (id) {
            if (id === 'md-ai-run-args') return mockArgsEl35;
            if (id === 'md-ai-preset') return mockPresetEl35;
            return origGetEl35 ? origGetEl35(id) : null;
        };
        ui.setAiMode('script');
        assert.strictEqual(mockArgsEl35.value, '', 'setAiMode("script") must clear default /qn /norestart');
        ui.setAiMode('install');
        assert.strictEqual(mockArgsEl35.value, '/qn /norestart', 'setAiMode("install") must restore preset args');
        global.document.getElementById = origGetEl35;

        const origMs35 = global.meshserver;
        const listeners35 = [];
        global.meshserver = {
            socket: {
                addEventListener: (ev, fn) => { if (ev === 'message') listeners35.push(fn); },
                removeEventListener: (ev, fn) => { const idx = listeners35.indexOf(fn); if (idx !== -1) listeners35.splice(idx, 1); }
            },
            send: (msg) => {
                setImmediate(() => {
                    listeners35.slice().forEach(fn => fn({ data: JSON.stringify({ action: 'runcommands', responseid: msg.responseid, result: 'OK' }) }));
                    const rJson = 'RESULT_JSON:' + JSON.stringify({
                        status: 'installed',
                        installed: true,
                        exit_code: 0,
                        app_name: null,
                        app_version: null,
                        file_verified: false,
                        log_tail: '#< CLIXML\n<Objs><Obj S="information"><ToString>Done. Exclusions added.</ToString></Obj></Objs>'
                    });
                    listeners35.slice().forEach(fn => fn({ data: JSON.stringify({ action: 'msg', type: 'runcommands', responseid: msg.responseid, result: rJson }) }));
                });
            }
        };
        const res35 = await ui.runAiInstallWrapper({
            mode: 'script',
            fileName: 'custom_script.ps1',
            destPath: 'C:\\Temp',
            nodes: { 'n_35': { name: 'Kropotkin', os: 'Windows 10' } }
        }, 'n_35', '');
        global.meshserver = origMs35;
        assert(res35.log_tail.includes('Done. Exclusions added.') && !res35.log_tail.includes('<Objs'), 'parsed.log_tail must strip CLIXML tags');
        console.log('✅ setAiMode("script") arg cleanup & parsed.log_tail CLIXML cleanup verified');

        console.log('\n🎉 ALL 35 TESTS PASSED SUCCESSFULLY (100% OFFLINE)! 🎉');
    } finally {
        await mockHttp.close();
        try {
            fs.rmSync(testDataDir, { recursive: true, force: true });
        } catch (e) {}
    }
}

runTests().catch(err => {
    console.error('\n❌ TEST FAILED:', err);
    process.exit(1);
});
