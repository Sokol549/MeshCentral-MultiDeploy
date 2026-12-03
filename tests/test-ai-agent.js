/**
 * Automated Test Suite for MeshCentral MultiDeploy AI Agent Engine
 * Covers:
 * 1. Module instantiation and settings storage
 * 2. Settings API (GET/POST)
 * 3. MeshCentral Tagging API with DB and Event dispatch
 * 4. AI Chat proxy with real OpenAI-compatible endpoint (https://ai.starimg.ru/v1)
 * 5. Telemetry evaluation & probe output parsing
 * 6. Edge cases and error handling
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');

const multideployFactory = require('../multideploy.js');

// Mock MeshCentral environment
const testDataDir = path.join(__dirname, 'test-mesh-data');
if (!fs.existsSync(testDataDir)) fs.mkdirSync(testDataDir, { recursive: true });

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
            if (testNodesDb[id]) {
                cb(null, [testNodesDb[id]]);
            } else {
                cb(null, []);
            }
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
        dispatchedEvents.push({ targets: targets, parent: parent, evt: evt });
    },
    webserver: {
        wsagents: {}
    }
};

const plugin = multideployFactory({ meshServer: mockMeshServer });

// Mock Express app to capture registered routes
const routes = { get: {}, post: {} };
const mockApp = {
    get: function (route, handler) { routes.get[route] = handler; },
    post: function (route, handler) { routes.post[route] = handler; }
};

plugin.hook_setupHttpHandlers({ app: mockApp });

// Helper to simulate HTTP requests to Express handlers
function simulateRequest(method, routePath, bodyObj, queryObj) {
    return new Promise((resolve) => {
        const handler = method === 'GET' ? routes.get[routePath] : routes.post[routePath];
        if (!handler) {
            return resolve({ statusCode: 404, body: { error: 'Route not found: ' + routePath } });
        }

        const rawBody = bodyObj ? JSON.stringify(bodyObj) : '';
        const req = {
            headers: { 'content-type': 'application/json' },
            params: {},
            query: queryObj || {},
            on: function (event, cb) {
                if (event === 'data' && rawBody) cb(Buffer.from(rawBody));
                if (event === 'end') cb();
            }
        };

        let responseStatusCode = 200;
        let responseBody = null;

        const res = {
            status: function (code) {
                responseStatusCode = code;
                return res;
            },
            json: function (data) {
                responseBody = data;
                resolve({ statusCode: responseStatusCode, body: responseBody });
            },
            send: function (data) {
                responseBody = data;
                resolve({ statusCode: responseStatusCode, body: responseBody });
            }
        };

        handler(req, res);
    });
}

async function runTests() {
    console.log('--- Starting MultiDeploy AI Agent Tests ---');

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
        aiVerificationTimeout: 120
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

    // Idempotency: adding same tag again shouldn't duplicate
    const tagRes2 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', {
        nodeId: 'node//pharmacy_01',
        tag: '1C_v2.5_ok'
    });
    assert.strictEqual(tagRes2.body.tags.filter(t => t === '1C_v2.5_ok').length, 1, 'Duplicate tag inserted');
    console.log('✅ Tag idempotency verified (no duplicates)');

    // Edge cases for tag API
    const tagBad1 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', { nodeId: '', tag: 'test' });
    assert.strictEqual(tagBad1.statusCode, 400);
    const tagBad2 = await simulateRequest('POST', '/plugin/multideploy/api/add-tag', { nodeId: 'node//unknown', tag: 'test' });
    assert.strictEqual(tagBad2.body.ok, false);
    console.log('✅ Tag API edge cases handled correctly');

    // 4. Real AI Connection test (/api/ai-test)
    if (process.env.MULTIDEPLOY_AI_API_KEY) {
        console.log('\n[Test 4] Testing real AI Connection to ai.starimg.ru (/api/ai-test)...');
        const aiTestRes = await simulateRequest('POST', '/plugin/multideploy/api/ai-test', {});
        assert.strictEqual(aiTestRes.body.ok, true, 'AI test connection failed: ' + (aiTestRes.body.error || ''));
        assert(aiTestRes.body.latencyMs > 0, 'Invalid latency');
        console.log('✅ AI Connection successful: model=' + aiTestRes.body.model + ', latency=' + aiTestRes.body.latencyMs + 'ms, reply="' + aiTestRes.body.reply + '"');

        // 5. Real AI Evaluation of Installation Probe (/api/ai-chat)
        console.log('\n[Test 5] Testing AI Evaluation of installation probe (/api/ai-chat)...');
        const aiChatRes = await simulateRequest('POST', '/plugin/multideploy/api/ai-chat', {
            messages: [
                {
                    role: 'system',
                    content: 'Ты — ИИ-инженер MeshCentral. Проанализируй данные телеметрии установки ПО на удаленный компьютер и определи результат. Отвечай строго в формате JSON: {"installed": true/false, "confidence": 0-100, "summary": "краткое резюме на русском", "retry_needed": true/false}'
                },
                {
                    role: 'user',
                    content: JSON.stringify({
                        targetNode: 'Аптека №12 (Касса)',
                        fileName: '1C_Enterprise_8.3.25.msi',
                        exitCode: 0,
                        attempt: 1,
                        telemetry: {
                            fileExists: true,
                            fileSize: 45829120,
                            installed: [{ name: '1C:Предприятие 8.3 (8.3.25)', version: '8.3.25' }],
                            installerProcs: [],
                            recentEvents: [{ id: 11707, message: 'Установка успешно завершена.' }]
                        }
                    })
                }
            ]
        });

        assert.strictEqual(aiChatRes.statusCode, 200);
        assert.strictEqual(aiChatRes.body.ok, true);
        assert(aiChatRes.body.data && aiChatRes.body.data.choices && aiChatRes.body.data.choices[0]);
        const rawContent = aiChatRes.body.data.choices[0].message.content.trim();
        const cleanContent = rawContent.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
        const verdict = JSON.parse(cleanContent);
        assert.strictEqual(verdict.installed, true, 'AI should confirm installation');
        assert(verdict.confidence >= 80, 'AI confidence should be high');
        assert(typeof verdict.summary === 'string' && verdict.summary.length > 5, 'Summary should be provided');
        console.log('✅ AI Analysis verdict received: installed=' + verdict.installed + ', confidence=' + verdict.confidence + '%, summary="' + verdict.summary + '"');
    } else {
        console.log('\n[Test 4-5] MULTIDEPLOY_AI_API_KEY not set: verifying graceful auth failure...');
        const aiTestRes = await simulateRequest('POST', '/plugin/multideploy/api/ai-test', {});
        assert.strictEqual(aiTestRes.body.ok, false);
        console.log('✅ Graceful error returned without API key: ' + aiTestRes.body.error);
    }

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
    if (wsSent[0].settings.aiApiKey) {
        assert(wsSent[0].settings.aiApiKey.startsWith('***'), 'API key should be masked in getSettings');
    }

    plugin.serveraction({ pluginaction: 'addTag', requestId: 'req_2', nodeId: 'node//pharmacy_02', tag: 'WS_TAG_OK' }, mockClient);
    assert.strictEqual(wsSent.length, 2);
    assert.strictEqual(wsSent[1].requestId, 'req_2');
    assert.strictEqual(wsSent[1].ok, true);
    assert(testNodesDb['node//pharmacy_02'].tags.includes('WS_TAG_OK'));
    console.log('✅ WebSocket RPC (getSettings with masking & addTag) passed');

    // 7. Test PowerShell Install Wrapper, UTF-16LE Base64 Cyrillic encoding, RESULT_JSON parser, and retry args
    console.log('\n[Test 7] Testing PowerShell wrapper, UTF-16LE Base64 Cyrillic encoding, and RESULT_JSON parser...');
    const { execFileSync } = require('child_process');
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

    // Verify UTF-16LE Base64 encoding preserves Cyrillic & special characters through real powershell.exe
    const cyrillicTestName = 'Аптека №1 — "Тест" & (1С:Предприятие) ёЁ';
    const psEchoScript = [
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        "$obj = [ordered]@{ status = 'installed'; installed = $true; exit_code = 0; app_name = '" + cyrillicTestName.replace(/'/g, "''") + "'; app_version = '8.3.25'; file_verified = $true; log_tail = $null };",
        "Write-Output 'NOISY_INSTALLER_LINE_1';",
        "Write-Output ('RESULT_JSON:' + ($obj | ConvertTo-Json -Compress))"
    ].join('\n');

    const encodedEcho = ui.encodePowerShellUtf16LE(psEchoScript);
    assert.strictEqual(Buffer.from(encodedEcho, 'base64').toString('utf16le'), psEchoScript, 'UTF-16LE roundtrip mismatch');

    const psStdout = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedEcho
    ], { encoding: 'utf8', timeout: 15000 });

    const parsedCyrillic = ui.parseWrapperResultJson(psStdout);
    assert(parsedCyrillic, 'Failed to parse RESULT_JSON from real PowerShell output');
    assert.strictEqual(parsedCyrillic.status, 'installed');
    assert.strictEqual(parsedCyrillic.installed, true);
    assert.strictEqual(parsedCyrillic.exit_code, 0);
    assert.strictEqual(parsedCyrillic.app_name, cyrillicTestName, 'Cyrillic/special chars corrupted in UTF-16LE -> UTF-8 pipeline');
    assert.strictEqual(parsedCyrillic.file_verified, true);
    console.log('✅ Real powershell.exe -EncodedCommand UTF-16LE -> UTF-8 Cyrillic roundtrip verified');

    // Verify wrapper script generation for EXE and MSI (syntax & structure)
    const exeWrapper = ui.buildWindowsInstallWrapperScript({
        fullPath: 'C:\\Аптека\\dahua_monitor.exe',
        runArgs: '/S',
        expectedName: 'Dahua Zabbix Monitor',
        expectedFile: 'C:\\zabbix\\dahua\\dahua_monitor.exe'
    });
    assert(exeWrapper.includes('[Console]::OutputEncoding=[Text.Encoding]::UTF8'), 'Missing UTF8 OutputEncoding');
    assert(exeWrapper.includes('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'), 'Missing x64 Uninstall');
    assert(exeWrapper.includes('HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'), 'Missing WOW6432Node Uninstall');
    assert(exeWrapper.includes('sleep 3'), 'Missing 3s polling interval');
    assert(exeWrapper.includes('RESULT_JSON:'), 'Missing RESULT_JSON marker');
    const exeCmd = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + ui.encodePowerShellUtf16LE(exeWrapper);
    assert(exeCmd.length < 7500, 'Command length (' + exeCmd.length + ') exceeds safe cmd.exe 8191 limit');
    console.log('✅ Wrapper command length: ' + exeCmd.length + ' chars (< 8191 cmd.exe limit)');

    const msiWrapper = ui.buildWindowsInstallWrapperScript({
        fullPath: 'C:\\Temp\\1c_setup.msi',
        runArgs: '/qn /norestart',
        expectedName: '',
        expectedFile: ''
    });
    assert(msiWrapper.includes("saps 'msiexec.exe'"), 'Missing msiexec invocation');
    assert(msiWrapper.includes('/L*V'), 'Missing MSI verbose log flag');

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

    // 8. Test Web Search for silent install args (webSearchSilentArgs)
    console.log('\n[Test 8] Testing online silent-switch search (SilentInstallHQ + Winget.run)...');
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
    assert(Array.isArray(webSearchRes.results) && webSearchRes.results.length > 0, 'Expected at least 1 online result for AnyDesk');
    console.log('✅ Online search returned ' + webSearchRes.results.length + ' source(s) for "' + webSearchRes.query + '"');

    // 9. Test Monitor Filters, Log Export (completed & failed), and AI Verdict expand/collapse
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
    ui.setMonitorFilter('failed'); // second click toggles back to 'all'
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
    assert(successLog.includes('Аптека 1 — Касса'), 'Success log must contain completed node');
    assert(!successLog.includes('Аптека 2 — Касса ИБ'), 'Success log must not contain failed node');
    assert(successLog.includes('Установка завершена (код 0)'));

    const failedLog = ui.buildExportLogText(mockJob, 'failed');
    assert(failedLog.includes('Аптека 2 — Касса ИБ'), 'Failed log must contain failed node');
    assert(!failedLog.includes('Аптека 1 — Касса'), 'Failed log must not contain completed node');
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
    assert(taggedNode && Array.isArray(taggedNode.tags) && taggedNode.tags.includes('1C_v2.5_ok'), '/api/nodes must return node tags');

    ui.nodes = [
        { _id: 'n1', name: 'г. Анапа - касса ИБ', meshid: 'm1', ip: '10.1.1.1', os: 'Windows', tags: ['Dahua', '1C'] },
        { _id: 'n2', name: 'г. Анапа - касса 2', meshid: 'm1', ip: '10.1.1.2', os: 'Windows', tags: ['1C'] },
        { _id: 'n3', name: 'г. Абинск - касса ИБ', meshid: 'm2', ip: '10.1.2.1', os: 'Windows', tags: [] }
    ];
    const availTags = ui.getAvailableTags();
    assert.deepStrictEqual(availTags, ['1C', 'Dahua']);
    const tagOptsHtml = ui.buildTagFilterOptions('no:Dahua');
    assert(tagOptsHtml.includes('value="has:Dahua"') && tagOptsHtml.includes('value="no:Dahua"'));

    // Combine tag filter with name search
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[0], 'all', 'has:Dahua', 'анапа'), true);
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[1], 'all', 'has:Dahua', 'анапа'), false);
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[1], 'all', 'no:Dahua', 'анапа'), true);
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', 'no:Dahua', 'анапа'), false); // doesn't match 'анапа'
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', '__no_tags__', 'абинск'), true);
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[0], 'all', '__has_any__', 'иб'), true);
    assert.strictEqual(ui.nodeMatchesFilters(ui.nodes[2], 'all', '__has_any__', 'иб'), false);
    console.log('✅ Tag filtering + search combination verified');

    // 11. Test smart pharmacy list parsing (semicolon-separated addresses) + must-contain filter ("ИБ")
    console.log('\n[Test 11] Testing smart pharmacy address list parsing & must-contain filter...');
    const sampleList = 'Михайловск — ул. Ленина, 198; Серова, 486/1; мкр. Любимово, 2; Адмирала Крузенштерна, 6, к. 3; Будённовск — ул. Чехова, 197.';
    const parsedTokens = ui.parsePharmacyTokens(sampleList);
    assert.strictEqual(parsedTokens.length, 5, 'Semicolon-separated addresses must not be split on commas');

    const pharmacyTestNodes = [
        { _id: 'p1', name: 'г. Михайловск, ул. Ленина, д. 198 - касса ИБ', ip: '10.0.1.1', online: true },
        { _id: 'p2', name: 'г. Михайловск, ул. Ленина, д. 198 - касса 2', ip: '10.0.1.2', online: true },
        { _id: 'p3', name: 'г. Анапа, ул. Ленина, д. 180 - касса ИБ', ip: '10.0.1.3', online: true },
        { _id: 'p4', name: 'г. Краснодар, мкр. Любимово, д. 2 - касса ИБ', ip: '10.0.1.4', online: true },
        { _id: 'p5', name: 'г. Краснодар, ул. Адмирала Крузенштерна, д. 6, корп. 3 - касса ИБ', ip: '10.0.1.5', online: true },
        { _id: 'p6', name: 'г. Буденновск, ул. Чехова, д. 197 - касса ИБ', ip: '10.0.1.6', online: true },
        { _id: 'p7', name: 'г. Ставрополь, ул. Серова, д. 486/1 - касса 1', ip: '10.0.1.7', online: true }
    ];
    ui.nodes = pharmacyTestNodes;

    // Mock DOM elements for selectNodesByPharmacyText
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

    // Must select p1, p4, p5, p6; must NOT select p2 (no ИБ), p3 (Anapa != Mikhaylovsk), p7 (no ИБ)
    assert.strictEqual(!!ui.selectedNodes['p1'], true, 'p1 must be selected');
    assert.strictEqual(!!ui.selectedNodes['p2'], false, 'p2 lacks ИБ');
    assert.strictEqual(!!ui.selectedNodes['p3'], false, 'p3 is Anapa, not Mikhaylovsk');
    assert.strictEqual(!!ui.selectedNodes['p4'], true, 'p4 (Любимово, 2) must be selected');
    assert.strictEqual(!!ui.selectedNodes['p5'], true, 'p5 (Крузенштерна 6 к 3) must be selected');
    assert.strictEqual(!!ui.selectedNodes['p6'], true, 'p6 (Буденновск ё/е) must be selected');
    assert.strictEqual(!!ui.selectedNodes['p7'], false, 'p7 lacks ИБ');
    console.log('✅ Smart pharmacy address parsing + "ИБ" must-contain filter verified');

    // 12. Test AI Agent autonomous decision modes (stop_fail, retry_same_args, retry_new_args)
    console.log('\n[Test 12] Testing AI Agent autonomous decision modes...');
    assert.strictEqual(
        ui.getNextAlternativeSilentArgs('dahua_monitor.exe', '--install --quiet', 1, { decision: 'stop_fail', root_cause: 'prerequisite' }, ['--install --quiet']),
        null,
        'stop_fail must not suggest alternative args'
    );
    assert.strictEqual(
        ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'retry_same_args', root_cause: 'locked_file' }, ['/qn /norestart']),
        '/qn /norestart',
        'retry_same_args must preserve current args even for .msi'
    );
    assert.strictEqual(
        ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'retry_new_args', alternative_args: '/qn ALLUSERS=1 /norestart' }, ['/qn /norestart']),
        '/qn ALLUSERS=1 /norestart',
        'retry_new_args must allow AI-suggested alternative_args even for .msi'
    );
    console.log('✅ AI Agent autonomous decision modes verified');

    // 13. Test upgradeMode handling for MSI 1638 / already_installed
    console.log('\n[Test 13] Testing upgradeMode handling for already_installed / 1638...');
    assert.strictEqual(
        ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'stop_fail', root_cause: 'already_installed' }, ['/qn /norestart'], null, false, 1638),
        null,
        'Without upgradeMode, already_installed must stop'
    );
    assert.strictEqual(
        ui.getNextAlternativeSilentArgs('1c_setup.msi', '/qn /norestart', 1, { decision: 'stop_fail', root_cause: 'already_installed' }, ['/qn /norestart'], null, true, 1638),
        '/qn REINSTALL=ALL REINSTALLMODE=vomus /norestart',
        'With upgradeMode=true and MSI 1638, must suggest REINSTALL=ALL REINSTALLMODE=vomus'
    );
    console.log('✅ upgradeMode MSI 1638 / already_installed handling verified');

    // 14. Test canAiConfirmInstalled (portable tools & in-place upgrades with exit_code 0/3010)
    console.log('\n[Test 14] Testing canAiConfirmInstalled...');
    assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 0, installed: false }, { decision: 'confirm_installed' }), true);
    assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 3010, installed: false }, { decision: 'confirm_installed' }), true);
    assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 1, installed: false }, { decision: 'confirm_installed' }), false, 'Must not confirm when exit_code != 0 and != 3010');
    assert.strictEqual(ui.canAiConfirmInstalled({ exit_code: 0, installed: false }, { decision: 'stop_fail' }), false);
    console.log('✅ canAiConfirmInstalled verified');

    // Clean up test data dir
    try {
        fs.rmSync(testDataDir, { recursive: true, force: true });
    } catch (e) {}

    console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY! 🎉');
}

runTests().catch(err => {
    console.error('\n❌ TEST FAILED:', err);
    process.exit(1);
});
