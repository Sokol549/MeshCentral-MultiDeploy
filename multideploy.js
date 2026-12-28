/**
 * MeshCentral Multi-Device File Deployer Plugin
 * Author: sokol549
 * License: Apache-2.0
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { URL } = require('url');

module.exports = function (parent) {
    var obj = {};
    obj.parent = parent;
    obj.meshServer = parent.meshServer || parent.parent;

    // Storage paths
    var dataPath = obj.meshServer.datapath || path.join(__dirname, '../../meshcentral-data');
    var pluginStorageDir = path.join(dataPath, 'multideploy');
    var filesStorageDir = path.join(pluginStorageDir, 'files');
    var historyFile = path.join(pluginStorageDir, 'history.json');
    var activeJobsFile = path.join(pluginStorageDir, 'active_jobs.json');
    var settingsFile = path.join(pluginStorageDir, 'settings.json');
    var scriptsFile = path.join(pluginStorageDir, 'scripts.json');

    // Default configuration including AI Agent settings
    var defaultSettings = {
        aiBaseUrl: process.env.MULTIDEPLOY_AI_BASE_URL || 'https://ai.starimg.ru/v1',
        aiApiKey: process.env.MULTIDEPLOY_AI_API_KEY || '',
        aiModel: process.env.MULTIDEPLOY_AI_MODEL || 'gpt-6.2-sol',
        aiMaxRetries: 2,
        aiAutoClean: true,
        aiVerificationTimeout: 180
    };
    var pluginSettings = Object.assign({}, defaultSettings);

    function loadSettings() {
        try {
            if (fs.existsSync(settingsFile)) {
                var loaded = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
                if (loaded && typeof loaded === 'object') {
                    pluginSettings = Object.assign({}, defaultSettings, loaded);
                }
            }
        } catch (e) {
            console.log('[MultiDeploy] Failed to load settings:', e.message);
        }
    }

    function saveSettings(newSettings) {
        try {
            pluginSettings = Object.assign({}, pluginSettings, newSettings);
            fs.writeFileSync(settingsFile, JSON.stringify(pluginSettings, null, 2), 'utf8');
            return true;
        } catch (e) {
            console.log('[MultiDeploy] Failed to save settings:', e.message);
            return false;
        }
    }
    loadSettings();

    // In-memory state
    var activeJobs = {};
    var jobHistory = [];
    var routeRegistrationAttempts = 0;
    var apiTokens = {};
    var connectedClients = [];
    var FILE_TTL_MS = 24 * 60 * 60 * 1000;

    function isValidFileId(fileId) {
        return typeof fileId === 'string' && /^[a-zA-Z0-9_-]+$/.test(fileId);
    }

    function issueApiToken(user) {
        var userid = (user && (user._id || user.name || user.id)) ? String(user._id || user.name || user.id) : 'admin';
        for (var existing in apiTokens) {
            if (apiTokens[existing] && apiTokens[existing].userid === userid) {
                return existing;
            }
        }
        var token = crypto.randomBytes(32).toString('hex');
        apiTokens[token] = { userid: userid, createdAt: Date.now() };
        return token;
    }

    function isValidApiToken(token) {
        return typeof token === 'string' && token.length >= 32 && Object.prototype.hasOwnProperty.call(apiTokens, token);
    }

    function requireAdminAuth(req, res, next) {
        if (req && req.session && req.session.userid) {
            return next();
        }
        var headerToken = (req && req.headers) ? (req.headers['x-multideploy-token'] || '') : '';
        if (!headerToken && req && req.headers && typeof req.headers.authorization === 'string') {
            if (req.headers.authorization.indexOf('Bearer ') === 0) {
                headerToken = req.headers.authorization.slice(7).trim();
            }
        }
        var queryToken = (req && req.query && req.query.apiToken) ? String(req.query.apiToken) : '';
        if (isValidApiToken(headerToken) || isValidApiToken(queryToken)) {
            return next();
        }
        return res.status(401).json({ ok: false, error: 'Unauthorized: authentication required' });
    }

    function withAdminAuth(handler) {
        return function (req, res) {
            return requireAdminAuth(req, res, function () {
                return handler(req, res);
            });
        };
    }

    function registerConnectedClient(client) {
        if (!client) return;
        if (connectedClients.indexOf(client) === -1) {
            connectedClients.push(client);
        }
    }

    function sanitizeJobForClient(job) {
        if (!job) return null;
        var copy = JSON.parse(JSON.stringify(job));
        if (copy.nodes) {
            for (var nid in copy.nodes) {
                if (copy.nodes[nid]) delete copy.nodes[nid].token;
            }
        }
        return copy;
    }

    function broadcastToAdmins(payload) {
        if (!connectedClients.length) return;
        var alive = [];
        for (var i = 0; i < connectedClients.length; i++) {
            var cl = connectedClients[i];
            if (!cl) continue;
            if (cl.ws && typeof cl.ws.readyState === 'number' && cl.ws.readyState > 1) continue;
            try {
                sendToClient(cl, payload);
                alive.push(cl);
            } catch (e) {
                // Drop disconnected client
            }
        }
        connectedClients = alive;
    }

    function saveActiveJobs() {
        try {
            if (!fs.existsSync(pluginStorageDir)) fs.mkdirSync(pluginStorageDir, { recursive: true });
            var tmpFile = activeJobsFile + '.tmp';
            fs.writeFileSync(tmpFile, JSON.stringify(activeJobs, null, 2), 'utf8');
            fs.renameSync(tmpFile, activeJobsFile);
        } catch (e) {
            console.log('[MultiDeploy] Failed to save active_jobs.json:', e.message);
        }
    }

    function cleanupJobFileIfUnused(fileId) {
        if (!isValidFileId(fileId)) return;
        for (var jid in activeJobs) {
            if (activeJobs[jid] && activeJobs[jid].fileId === fileId) {
                return; // Still referenced by an active/waiting job
            }
        }
        try {
            var fp = path.join(filesStorageDir, fileId);
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch (e) {
            console.log('[MultiDeploy] File cleanup error:', e.message);
        }
    }

    function cleanupExpiredFiles() {
        try {
            if (!fs.existsSync(filesStorageDir)) return;
            var now = Date.now();
            var files = fs.readdirSync(filesStorageDir);
            for (var i = 0; i < files.length; i++) {
                var f = files[i];
                if (!isValidFileId(f)) continue;
                var inUse = false;
                for (var jid in activeJobs) {
                    if (activeJobs[jid] && activeJobs[jid].fileId === f) { inUse = true; break; }
                }
                if (inUse) continue;
                var fp = path.join(filesStorageDir, f);
                var st = fs.statSync(fp);
                if (now - st.mtimeMs > FILE_TTL_MS) {
                    fs.unlinkSync(fp);
                }
            }
        } catch (e) { /* ignore */ }
    }

    function loadActiveJobs() {
        try {
            if (fs.existsSync(activeJobsFile)) {
                var parsed = JSON.parse(fs.readFileSync(activeJobsFile, 'utf8'));
                if (parsed && typeof parsed === 'object') {
                    activeJobs = parsed;
                    for (var jid in activeJobs) {
                        var job = activeJobs[jid];
                        if (!job || !job.nodes) continue;
                        job.activeTransfers = 0;
                        for (var nid in job.nodes) {
                            var n = job.nodes[nid];
                            if (n.status === 'downloading' || n.status === 'running' || n.status === 'probing' || n.status === 'verifying') {
                                n.status = (job.waitOfflineHours > 0 && !getAgent(nid)) ? 'waiting_online' : 'queued';
                            }
                        }
                    }
                }
            }
        } catch (e) {
            console.log('[MultiDeploy] Failed to load active_jobs.json:', e.message);
        }
    }

    // Ensure storage directories exist
    try {
        if (!fs.existsSync(pluginStorageDir)) fs.mkdirSync(pluginStorageDir, { recursive: true });
        if (!fs.existsSync(filesStorageDir)) fs.mkdirSync(filesStorageDir, { recursive: true });
        if (fs.existsSync(historyFile)) {
            jobHistory = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
        }
        loadActiveJobs();
    } catch (e) {
        console.log('[MultiDeploy] Init error:', e.message);
    }

    var DEFAULT_SCRIPTS = [
        {
            id: 'builtin_audit_disk_ram',
            name: 'Аудит свободного места на дисках и RAM',
            fileName: 'audit_disk_ram.ps1',
            lang: 'ps1',
            description: 'Выводит свободное место на локальных дисках и объём доступной оперативной памяти.',
            builtin: true,
            updatedAt: 0,
            code: [
                '$nodeName = if ($env:MD_NODE_NAME) { $env:MD_NODE_NAME } else { $env:COMPUTERNAME }',
                '$os = Get-CimInstance Win32_OperatingSystem',
                '$totalRamGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)',
                '$freeRamGb = [math]::Round($os.FreePhysicalMemory / 1MB, 2)',
                '$disks = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {',
                '    $freeGb = [math]::Round($_.FreeSpace / 1GB, 2)',
                '    $sizeGb = [math]::Round($_.Size / 1GB, 2)',
                '    "$($_.DeviceID) $freeGb/$sizeGb GB"',
                '}',
                'Write-Output ("[$nodeName] RAM: $freeRamGb/$totalRamGb GB | Диски: " + ($disks -join "; "))'
            ].join('\n')
        },
        {
            id: 'builtin_service_restart',
            name: 'Проверка и перезапуск службы Windows',
            fileName: 'check_restart_service.ps1',
            lang: 'ps1',
            description: 'Проверяет состояние указанной службы Windows и запускает/перезапускает её.',
            builtin: true,
            updatedAt: 0,
            code: [
                'param([string]$ServiceName = "Spooler")',
                '$svc = Get-Service -Name $ServiceName -ErrorAction Stop',
                'if ($svc.Status -ne "Running") {',
                '    Start-Service -Name $ServiceName -ErrorAction Stop',
                '    Write-Output "Служба $ServiceName запущена"',
                '} else {',
                '    Restart-Service -Name $ServiceName -Force -ErrorAction Stop',
                '    Write-Output "Служба $ServiceName перезапущена (Running)"',
                '}'
            ].join('\n')
        },
        {
            id: 'builtin_clean_temp',
            name: 'Очистка временных папок Temp',
            fileName: 'clean_temp.ps1',
            lang: 'ps1',
            description: 'Удаляет временные файлы старше 7 дней из %TEMP% и C:\\Windows\\Temp.',
            builtin: true,
            updatedAt: 0,
            code: [
                'param([int]$Days = 7)',
                '$limit = (Get-Date).AddDays(-$Days)',
                '$paths = @($env:TEMP, "$env:SystemRoot\\Temp") | Select-Object -Unique',
                '$removed = 0; [int64]$freedBytes = 0',
                'foreach ($p in $paths) {',
                '    if (Test-Path $p) {',
                '        Get-ChildItem -Path $p -Force -Recurse -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer -and $_.LastWriteTime -lt $limit } | ForEach-Object {',
                '            $sz = $_.Length',
                '            try { Remove-Item $_.FullName -Force -ErrorAction Stop; $removed++; $freedBytes += $sz } catch {}',
                '        }',
                '    }',
                '}',
                '$freedMb = [math]::Round($freedBytes / 1MB, 2)',
                'Write-Output "Удалено файлов: $removed, освобождено: $freedMb MB"'
            ].join('\n')
        },
        {
            id: 'builtin_net_check',
            name: 'Проверка доступности хоста/порта и DNS',
            fileName: 'check_host_port_dns.ps1',
            lang: 'ps1',
            description: 'Проверяет разрешение DNS-имени и TCP-подключение к целевому хосту и порту.',
            builtin: true,
            updatedAt: 0,
            code: [
                'param([string]$TargetHost = "8.8.8.8", [int]$Port = 443, [int]$TimeoutMs = 3000)',
                '$ips = [System.Net.Dns]::GetHostAddresses($TargetHost) | ForEach-Object { $_.IPAddressToString }',
                '$tcp = New-Object System.Net.Sockets.TcpClient',
                '$iar = $tcp.BeginConnect($TargetHost, $Port, $null, $null)',
                '$ok = $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)',
                'if (-not $ok) { $tcp.Close(); Write-Error "Таймаут подключения к ${TargetHost}:${Port}"; exit 1 }',
                'try { $tcp.EndConnect($iar); $tcp.Close() } catch { Write-Error "Порт ${TargetHost}:${Port} недоступен: $($_.Exception.Message)"; exit 1 }',
                'Write-Output ("OK: $TargetHost (" + ($ips -join ",") + ") порт $Port доступен")'
            ].join('\n')
        }
    ];

    function ensureScriptsLibrary() {
        try {
            if (!fs.existsSync(pluginStorageDir)) fs.mkdirSync(pluginStorageDir, { recursive: true });
            if (fs.existsSync(scriptsFile)) {
                var parsed = JSON.parse(fs.readFileSync(scriptsFile, 'utf8'));
                if (Array.isArray(parsed)) {
                    var migrated = false;
                    var builtinMap = {};
                    DEFAULT_SCRIPTS.forEach(function (ds) { builtinMap[ds.id] = ds; });
                    parsed.forEach(function (item) {
                        if (item && item.builtin && !item.updatedAt && builtinMap[item.id] && item.code !== builtinMap[item.id].code) {
                            item.code = builtinMap[item.id].code;
                            migrated = true;
                        }
                    });
                    if (migrated) saveScriptsLibrary(parsed);
                    return parsed;
                }
            }
        } catch (e) {
            console.log('[MultiDeploy] Failed to load scripts library:', e.message);
        }
        var initial = DEFAULT_SCRIPTS.map(function (s) { return Object.assign({}, s); });
        saveScriptsLibrary(initial);
        return initial;
    }

    function saveScriptsLibrary(scripts) {
        try {
            if (!fs.existsSync(pluginStorageDir)) fs.mkdirSync(pluginStorageDir, { recursive: true });
            fs.writeFileSync(scriptsFile, JSON.stringify(scripts, null, 2), 'utf8');
            return true;
        } catch (e) {
            console.log('[MultiDeploy] Failed to save scripts library:', e.message);
            return false;
        }
    }

    ensureScriptsLibrary();

    function saveHistory() {
        try {
            var toSave = jobHistory.slice(-100);
            fs.writeFileSync(historyFile, JSON.stringify(toSave, null, 2), 'utf8');
        } catch (e) {
            console.log('[MultiDeploy] Failed to save history:', e.message);
        }
    }

    // Server-side startup hook
    obj.server_startup = function () {
        console.log('[MultiDeploy] Multi-Device File Deployer Plugin loaded.');
        registerRoutesWhenReady(30);
        // MeshCentral 1.3.x reloads the server module but otherwise keeps the
        // browser plugin bundle cached until a full server restart. Refresh it
        // here so a plugin-only reload also delivers the current client code.
        if (obj.meshServer && typeof obj.meshServer.updateMeshCore === 'function') {
            obj.meshServer.updateMeshCore();
        }
        resumeActiveJobsOnStartup();
    };

    // Hook called by MeshCentral when an agent connects and its core is stable
    obj.hook_agentCoreIsStable = function (agentOrNodeId) {
        var nodeId = null;
        if (typeof agentOrNodeId === 'string') {
            nodeId = agentOrNodeId;
        } else if (agentOrNodeId && typeof agentOrNodeId === 'object') {
            nodeId = agentOrNodeId.dbNodeKey || agentOrNodeId.nodeid || agentOrNodeId.nodeId || (agentOrNodeId.node && agentOrNodeId.node._id) || agentOrNodeId._id || null;
        }
        if (!nodeId) return;
        processWaitingOnlineForNode(nodeId);
    };

    // Express HTTP hook
    obj.hook_setupHttpHandlers = function (webserver) {
        // MeshCentral passes its WebServer object to this hook, not the Express app.
        registerRoutes(webserver && (webserver.app || webserver));
    };

    function getExpressApp() {
        if (!obj.meshServer) return null;
        return obj.meshServer.app || (obj.meshServer.webserver && obj.meshServer.webserver.app) || null;
    }

    function registerRoutesWhenReady(attemptsLeft) {
        try {
            if (registerRoutes(getExpressApp())) return;
        } catch (e) {
            console.log('[MultiDeploy] HTTP route registration failed:', e.message);
        }

        if (attemptsLeft > 0) {
            setTimeout(function () { registerRoutesWhenReady(attemptsLeft - 1); }, 1000);
        }
    }

    // Some MeshCentral releases load plugins before firing server hooks. Start an
    // independent registration check so the API does not depend on hook timing.
    function ensureRoutesRegistered() {
        try {
            if (registerRoutes(getExpressApp())) return;
        } catch (e) {
            console.log('[MultiDeploy] HTTP route registration failed:', e.message);
        }

        routeRegistrationAttempts++;
        if (routeRegistrationAttempts < 60) {
            setTimeout(ensureRoutesRegistered, 1000);
        } else {
            console.log('[MultiDeploy] HTTP routes were not registered after 60 seconds.');
        }
    }

    var _routeInitTimer = setTimeout(ensureRoutesRegistered, 1000);
    if (_routeInitTimer && typeof _routeInitTimer.unref === 'function') _routeInitTimer.unref();

    // Watchdog timer to catch timeouts, check waiting_online nodes, and clean expired files (runs every 10 seconds)
    var _watchdogTimer = setInterval(function () {
        var now = Date.now();
        var updated = false;
        for (var jobId in activeJobs) {
            var job = activeJobs[jobId];
            if (!job || job.status !== 'in_progress') continue;

            var allDone = true;
            var needSchedule = false;
            for (var nodeId in job.nodes) {
                var node = job.nodes[nodeId];
                if (node.status === 'waiting_online') {
                    if (job.offlineDeadline && now > job.offlineDeadline) {
                        node.status = 'failed';
                        node.error = 'Таймаут ожидания выхода в сеть (' + job.waitOfflineHours + ' ч)';
                        updated = true;
                    } else if (getAgent(nodeId)) {
                        node.status = 'queued';
                        node.stageText = 'В сети — запуск доставки';
                        node.lastActivity = now;
                        updated = true;
                        needSchedule = true;
                        allDone = false;
                    } else {
                        allDone = false;
                    }
                } else if (node.status === 'queued' || node.status === 'downloading' || node.status === 'running' || node.status === 'probing' || node.status === 'verifying') {
                    if (now - (node.lastActivity || job.startTime) > 10 * 60 * 1000) {
                        node.status = 'failed';
                        node.error = 'Превышено время ожидания (таймаут 10 минут)';
                        job.activeTransfers = Math.max(0, (job.activeTransfers || 1) - 1);
                        updated = true;
                    } else {
                        allDone = false;
                    }
                }
            }

            if (needSchedule) {
                scheduleServerJob(job);
            } else if (allDone) {
                finalizeJob(job);
                updated = true;
            }
        }
        if (updated) saveActiveJobs();
        cleanupExpiredFiles();
    }, 10000);
    if (_watchdogTimer && typeof _watchdogTimer.unref === 'function') _watchdogTimer.unref();

    function finalizeJob(job) {
        if (!job) return;
        job.endTime = Date.now();
        var successCount = 0;
        var failCount = 0;
        for (var n in job.nodes) {
            if (job.nodes[n].status === 'completed') successCount++;
            else failCount++;
        }
        job.successCount = successCount;
        job.failCount = failCount;
        if (job.status !== 'cancelled') {
            job.status = failCount === 0 ? 'completed' : (successCount === 0 ? 'failed' : 'partial');
        }

        delete activeJobs[job.jobId];
        jobHistory.unshift(sanitizeJobForClient(job));
        saveActiveJobs();
        saveHistory();
        cleanupJobFileIfUnused(job.fileId);
        broadcastToAdmins({ event: 'jobCompleted', job: sanitizeJobForClient(job) });
    }

    // Helper: get agent connection
    function getAgent(nodeId) {
        var wsagents = (obj.meshServer.webserver && obj.meshServer.webserver.wsagents) 
            ? obj.meshServer.webserver.wsagents 
            : obj.meshServer.wsagents;
        return wsagents ? wsagents[nodeId] : null;
    }

    // Helper: get base server URL
    function getServerUrl(req) {
        if (obj.meshServer.certificates && obj.meshServer.certificates.CommonName) {
            var proto = 'https://';
            var host = obj.meshServer.certificates.CommonName;
            var port = obj.meshServer.port || 443;
            if (port === 443) return proto + host;
            return proto + host + ':' + port;
        }
        if (req) {
            var host = req.headers.host;
            var proto = (req.connection && req.connection.encrypted) ? 'https://' : 'http://';
            return proto + host;
        }
        return 'http://127.0.0.1';
    }

    // Register all API & transfer routes
    function registerRoutes(app) {
        if (!app || typeof app.get !== 'function' || typeof app.post !== 'function') {
            return;
        }
        if (app._multideploy_registered) return true;
        app._multideploy_registered = true;
        console.log('[MultiDeploy] HTTP API routes registered.');

        // 1. Get nodes & meshes list from server database
        app.get('/plugin/multideploy/api/nodes', withAdminAuth(function (req, res) {
            try {
                var wsagents = (obj.meshServer.webserver && obj.meshServer.webserver.wsagents)
                    ? obj.meshServer.webserver.wsagents
                    : obj.meshServer.wsagents;

                function sendResult(rawNodes, rawMeshes) {
                    var nodes = (rawNodes || []).map(function (doc) {
                        var isOnline = !!(wsagents && wsagents[doc._id]);
                        return {
                            _id: doc._id,
                            name: doc.name || doc._id,
                            meshid: doc.meshid,
                            os: doc.os || 'Unknown',
                            osdesc: doc.osdesc || '',
                            ip: doc.ip || (wsagents && wsagents[doc._id] ? wsagents[doc._id].remoteAddress : ''),
                            online: isOnline,
                            tags: Array.isArray(doc.tags) ? doc.tags : []
                        };
                    });
                    var meshes = (rawMeshes || []).map(function (doc) {
                        return {
                            _id: doc._id,
                            name: doc.name || doc._id,
                            desc: doc.desc || ''
                        };
                    });

                    // Also supplement from active wsagents if node not in list
                    if (wsagents) {
                        var nodeMap = {};
                        nodes.forEach(function (n) { nodeMap[n._id] = true; });
                        for (var nid in wsagents) {
                            if (!nodeMap[nid]) {
                                var ag = wsagents[nid];
                                nodes.push({
                                    _id: nid,
                                    name: (ag.node && ag.node.name) || nid,
                                    meshid: (ag.node && ag.node.meshid) || '',
                                    os: (ag.node && ag.node.os) || 'Unknown',
                                    osdesc: '',
                                    ip: ag.remoteAddress || '',
                                    online: true,
                                    tags: (ag.node && Array.isArray(ag.node.tags)) ? ag.node.tags : []
                                });
                            }
                        }
                    }

                    res.json({ meshes: meshes, nodes: nodes });
                }

                if (obj.meshServer.db && typeof obj.meshServer.db.GetAllType === 'function') {
                    obj.meshServer.db.GetAllType('node', function (nodesError, rawNodes) {
                        obj.meshServer.db.GetAllType('mesh', function (meshesError, rawMeshes) {
                            if (nodesError || meshesError) {
                                console.log('[MultiDeploy] /api/nodes database error:', nodesError || meshesError);
                            }
                            sendResult(nodesError ? [] : rawNodes, meshesError ? [] : rawMeshes);
                        });
                    });
                } else {
                    console.log('[MultiDeploy] /api/nodes: MeshCentral database API GetAllType is unavailable.');
                    sendResult([], []);
                }
            } catch (e) {
                console.log('[MultiDeploy] /api/nodes error:', e.message);
                res.json({ meshes: [], nodes: [] });
            }
        }));

        // 2. Upload file to server (with fileId validation & optional SHA-256 check)
        app.post('/plugin/multideploy/api/upload', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (chunk) { body += chunk; });
            req.on('end', function () {
                try {
                    var data = JSON.parse(body || '{}');
                    var fileId = data.fileId ? String(data.fileId) : ('file_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex'));
                    if (!isValidFileId(fileId)) {
                        return res.status(400).json({ ok: false, error: 'Некорректный fileId (допустимы только буквы, цифры, _ и -)' });
                    }
                    var filePath = path.join(filesStorageDir, fileId);
                    var chunkIndex = (typeof data.chunkIndex === 'number') ? data.chunkIndex : 0;
                    var totalChunks = (typeof data.totalChunks === 'number') ? data.totalChunks : 1;

                    var buffer = Buffer.from(data.chunkData || '', 'base64');
                    if (chunkIndex === 0) {
                        fs.writeFileSync(filePath, buffer);
                    } else {
                        fs.appendFileSync(filePath, buffer);
                    }

                    var isLast = (chunkIndex + 1 >= totalChunks);
                    var sha256 = '';
                    var totalSize = 0;

                    if (isLast) {
                        var fileBytes = fs.readFileSync(filePath);
                        totalSize = fileBytes.length;
                        sha256 = crypto.createHash('sha256').update(fileBytes).digest('hex');
                        var expectedSha = (data.expectedSha256 || data.sha256 || '').toLowerCase().trim();
                        if (expectedSha && expectedSha !== sha256) {
                            try { fs.unlinkSync(filePath); } catch (ue) {}
                            return res.status(400).json({ ok: false, error: 'Ошибка целостности SHA-256: файл повреждён при передаче' });
                        }
                    }

                    res.json({
                        ok: true,
                        fileId: fileId,
                        chunkIndex: chunkIndex,
                        totalChunks: totalChunks,
                        completed: isLast,
                        size: totalSize,
                        sha256: sha256
                    });
                } catch (e) {
                    res.status(500).json({ error: 'Upload failed: ' + e.message });
                }
            });
        }));

        // 3. Start a deployment job (Server-side Orchestrator)
        app.post('/plugin/multideploy/api/deploy', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (chunk) { body += chunk; });
            req.on('end', function () {
                try {
                    var params = JSON.parse(body || '{}');
                    var result = createAndStartServerJob(params, getServerUrl(req));
                    if (!result.ok) {
                        return res.status(result.statusCode || 400).json({ ok: false, error: result.error });
                    }
                    res.json({ ok: true, jobId: result.job.jobId, total: result.job.totalCount, job: sanitizeJobForClient(result.job) });
                } catch (e) {
                    res.status(500).json({ ok: false, error: 'Deploy error: ' + e.message });
                }
            });
        }));

        // 4. Get active job status
        app.get('/plugin/multideploy/api/job/:jobId', withAdminAuth(function (req, res) {
            var jobId = req.params.jobId;
            var job = activeJobs[jobId];
            if (!job) {
                for (var i = 0; i < jobHistory.length; i++) {
                    if (jobHistory[i].jobId === jobId) {
                        return res.json(jobHistory[i]);
                    }
                }
                return res.status(404).json({ error: 'Задание не найдено' });
            }
            res.json(sanitizeJobForClient(job));
        }));

        // 5. Get list of all jobs
        app.get('/plugin/multideploy/api/jobs', withAdminAuth(function (req, res) {
            var list = [];
            for (var j in activeJobs) {
                list.push(sanitizeJobForClient(activeJobs[j]));
            }
            jobHistory.forEach(function (h) {
                if (!activeJobs[h.jobId]) list.push(h);
            });
            list.sort(function (a, b) { return b.startTime - a.startTime; });
            res.json(list.slice(0, 50));
        }));

        // 6. Cancel a job
        app.post('/plugin/multideploy/api/cancel/:jobId', withAdminAuth(function (req, res) {
            var jobId = req.params.jobId;
            var job = activeJobs[jobId];
            if (!job) return res.status(404).json({ error: 'Задание не найдено' });

            job.status = 'cancelled';
            for (var n in job.nodes) {
                var st = job.nodes[n].status;
                if (st === 'queued' || st === 'downloading' || st === 'running' || st === 'waiting_online' || st === 'probing' || st === 'verifying') {
                    job.nodes[n].status = 'failed';
                    job.nodes[n].error = 'Отменено пользователем';
                }
            }
            finalizeJob(job);
            res.json({ ok: true });
        }));

        // 7. Retry failed nodes
        app.post('/plugin/multideploy/api/retry/:jobId', withAdminAuth(function (req, res) {
            var jobId = req.params.jobId;
            var job = activeJobs[jobId];
            if (!job) {
                for (var i = 0; i < jobHistory.length; i++) {
                    if (jobHistory[i].jobId === jobId) {
                        job = JSON.parse(JSON.stringify(jobHistory[i]));
                        activeJobs[jobId] = job;
                        break;
                    }
                }
            }
            if (!job) return res.status(404).json({ error: 'Задание не найдено' });

            job.serverUrl = job.serverUrl || getServerUrl(req);
            job.status = 'in_progress';
            job.activeTransfers = 0;
            var retriedCount = 0;

            for (var nodeId in job.nodes) {
                var node = job.nodes[nodeId];
                if (node.status === 'failed') {
                    node.status = getAgent(nodeId) ? 'queued' : (job.waitOfflineHours > 0 ? 'waiting_online' : 'failed');
                    if (node.status !== 'failed') {
                        node.progress = 0;
                        node.bytesTransferred = 0;
                        node.error = null;
                        node.exitCode = null;
                        node.lastActivity = Date.now();
                        node.token = crypto.randomBytes(16).toString('hex');
                        retriedCount++;
                    }
                }
            }

            saveActiveJobs();
            scheduleServerJob(job);
            res.json({ ok: true, retriedCount: retriedCount });
        }));

        // 7b. Resume paused Canary job
        app.post('/plugin/multideploy/api/resume-canary/:jobId', withAdminAuth(function (req, res) {
            var jobId = req.params.jobId;
            var job = activeJobs[jobId];
            if (!job) return res.status(404).json({ ok: false, error: 'Задание не найдено' });
            if (job.status !== 'paused_canary') return res.status(400).json({ ok: false, error: 'Задание не в статусе paused_canary' });
            job.canaryPhase = 'passed';
            job.status = 'in_progress';
            saveActiveJobs();
            scheduleServerJob(job);
            res.json({ ok: true });
        }));

        // 8. Agent download endpoint
        app.get('/plugin/multideploy/dl', function (req, res) {
            var jobId = req.query.job;
            var nodeId = req.query.node;
            var token = req.query.token;

            var job = activeJobs[jobId];
            if (!job) return res.status(404).send('Job not found');
            if (!isValidFileId(job.fileId)) return res.status(400).send('Invalid fileId');

            var node = job.nodes[nodeId];
            if (!node || !token || node.token !== token) return res.status(403).send('Invalid token');

            var filePath = path.join(filesStorageDir, job.fileId);
            if (!fs.existsSync(filePath)) return res.status(404).send('File missing');

            var stat = fs.statSync(filePath);
            var totalSize = stat.size;

            node.status = 'downloading';
            node.lastActivity = Date.now();

            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Length': totalSize,
                'Content-Disposition': 'attachment; filename="' + encodeURIComponent(job.fileName) + '"'
            });

            var readStream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
            var transferred = 0;
            var lastTime = Date.now();
            var lastTransferred = 0;

            readStream.on('data', function (chunk) {
                transferred += chunk.length;
                node.bytesTransferred = transferred;
                node.progress = totalSize > 0 ? Math.round((transferred / totalSize) * 100) : 100;
                node.lastActivity = Date.now();

                var now = Date.now();
                var diff = (now - lastTime) / 1000;
                if (diff >= 0.5) {
                    node.speed = Math.round((transferred - lastTransferred) / diff);
                    lastTime = now;
                    lastTransferred = transferred;
                }
            });

            readStream.on('end', function () {
                node.bytesTransferred = totalSize;
                node.progress = 100;
                node.lastActivity = Date.now();
            });

            readStream.on('error', function (err) {
                node.status = 'failed';
                node.error = 'Сбой передачи потока: ' + err.message;
            });

            readStream.pipe(res);
        });

        // 9. Agent completion report endpoint (requires valid node.token)
        app.post('/plugin/multideploy/report', function (req, res) {
            var body = '';
            req.on('data', function (c) { body += c; });
            req.on('end', function () {
                try {
                    var report = JSON.parse(body || '{}');
                    var job = activeJobs[report.job];
                    if (!job) {
                        return res.status(404).json({ ok: false, error: 'Job not found' });
                    }
                    var node = job.nodes && job.nodes[report.node];
                    if (!node || !report.token || report.token !== node.token) {
                        return res.status(403).json({ ok: false, error: 'Invalid or missing node token' });
                    }

                    handleServerNodeReport(job, node, report, function () {
                        res.json({ ok: true });
                    });
                } catch (e) {
                    res.status(500).json({ ok: false, error: e.message });
                }
            });
        });

        function getSafeSettings() {
            var copy = Object.assign({}, pluginSettings);
            copy.aiApiKey = copy.aiApiKey ? ('***' + copy.aiApiKey.slice(-4)) : '';
            return copy;
        }

        // 10. Get plugin settings (including AI Agent settings)
        app.get('/plugin/multideploy/api/settings', withAdminAuth(function (req, res) {
            res.json({ ok: true, settings: getSafeSettings() });
        }));

        // 11. Save plugin settings
        app.post('/plugin/multideploy/api/settings', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (c) { body += c; });
            req.on('end', function () {
                try {
                    var data = JSON.parse(body || '{}');
                    if (data && typeof data === 'object') {
                        if (typeof data.aiApiKey === 'string' && data.aiApiKey.indexOf('***') === 0) {
                            delete data.aiApiKey;
                        }
                        saveSettings(data);
                        return res.json({ ok: true, settings: getSafeSettings() });
                    }
                    res.status(400).json({ error: 'Некорректный формат настроек' });
                } catch (e) {
                    res.status(500).json({ error: e.message });
                }
            });
        }));

        // 12. AI Chat completion proxy (handles CORS, TLS and timeouts)
        app.post('/plugin/multideploy/api/ai-chat', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (c) { body += c; });
            req.on('end', function () {
                try {
                    var reqData = JSON.parse(body || '{}');
                    var baseUrl = (pluginSettings.aiBaseUrl || 'https://ai.starimg.ru/v1').replace(/\/+$/, '');
                    var targetUrl = baseUrl + '/chat/completions';
                    var apiKey = pluginSettings.aiApiKey || '';
                    var model = reqData.model || pluginSettings.aiModel || 'gpt-6.2-sol';

                    var payload = JSON.stringify({
                        model: model,
                        messages: reqData.messages || [],
                        temperature: reqData.temperature !== undefined ? reqData.temperature : 0.1,
                        max_tokens: reqData.max_tokens || 2048
                    });

                    var urlObj = new URL(targetUrl);
                    var isHttps = urlObj.protocol === 'https:';
                    var httpMod = isHttps ? https : http;

                    var options = {
                        hostname: urlObj.hostname,
                        port: urlObj.port || (isHttps ? 443 : 80),
                        path: urlObj.pathname + (urlObj.search || ''),
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': 'Bearer ' + apiKey,
                            'Content-Length': Buffer.byteLength(payload)
                        },
                        timeout: (pluginSettings.aiVerificationTimeout || 180) * 1000
                    };

                    var proxyReq = httpMod.request(options, function (proxyRes) {
                        var resBody = '';
                        proxyRes.on('data', function (d) { resBody += d; });
                        proxyRes.on('end', function () {
                            try {
                                var parsed = JSON.parse(resBody);
                                if (proxyRes.statusCode >= 200 && proxyRes.statusCode < 300) {
                                    res.json({ ok: true, data: parsed });
                                } else {
                                    var msg = (parsed && parsed.error && parsed.error.message) ? parsed.error.message : ('HTTP ' + proxyRes.statusCode);
                                    res.status(proxyRes.statusCode).json({ ok: false, error: msg, raw: parsed });
                                }
                            } catch (pe) {
                                res.status(proxyRes.statusCode).json({ ok: false, error: 'Ошибка парсинга ответа ИИ: ' + pe.message, raw: resBody });
                            }
                        });
                    });

                    proxyReq.on('error', function (err) {
                        res.status(502).json({ ok: false, error: 'Сбой соединения с сервером ИИ: ' + err.message });
                    });

                    proxyReq.on('timeout', function () {
                        proxyReq.destroy();
                        res.status(504).json({ ok: false, error: 'Превышено время ожидания ответа ИИ' });
                    });

                    proxyReq.write(payload);
                    proxyReq.end();
                } catch (e) {
                    res.status(500).json({ ok: false, error: 'Внутренняя ошибка запроса к ИИ: ' + e.message });
                }
            });
        }));

        // 13. Test AI connection
        app.post('/plugin/multideploy/api/ai-test', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (c) { body += c; });
            req.on('end', function () {
                try {
                    var data = body ? JSON.parse(body) : {};
                    var baseUrl = (data.aiBaseUrl || pluginSettings.aiBaseUrl || 'https://ai.starimg.ru/v1').replace(/\/+$/, '');
                    var rawKey = (typeof data.aiApiKey === 'string' && data.aiApiKey.indexOf('***') !== 0) ? data.aiApiKey : '';
                    var apiKey = rawKey || pluginSettings.aiApiKey || '';
                    var model = data.aiModel || pluginSettings.aiModel || 'gpt-6.2-sol';

                    var payload = JSON.stringify({
                        model: model,
                        messages: [{ role: 'user', content: 'Ответь одним словом: РАБОТАЕТ' }],
                        temperature: 0.1,
                        max_tokens: 30
                    });

                    var urlObj = new URL(baseUrl + '/chat/completions');
                    var isHttps = urlObj.protocol === 'https:';
                    var httpMod = isHttps ? https : http;

                    var startTime = Date.now();
                    var testReq = httpMod.request({
                        hostname: urlObj.hostname,
                        port: urlObj.port || (isHttps ? 443 : 80),
                        path: urlObj.pathname,
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': 'Bearer ' + apiKey,
                            'Content-Length': Buffer.byteLength(payload)
                        },
                        timeout: 15000
                    }, function (testRes) {
                        var resp = '';
                        testRes.on('data', function (c) { resp += c; });
                        testRes.on('end', function () {
                            var latency = Date.now() - startTime;
                            try {
                                var parsed = JSON.parse(resp);
                                if (testRes.statusCode >= 200 && testRes.statusCode < 300) {
                                    var reply = (parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content) || 'РАБОТАЕТ';
                                    res.json({ ok: true, latencyMs: latency, reply: reply.trim(), model: model });
                                } else {
                                    var errMsg = (parsed.error && parsed.error.message) || ('HTTP ' + testRes.statusCode);
                                    res.json({ ok: false, latencyMs: latency, error: errMsg });
                                }
                            } catch (e) {
                                res.json({ ok: false, error: 'Некорректный ответ сервера: ' + resp });
                            }
                        });
                    });

                    testReq.on('error', function (err) {
                        res.json({ ok: false, error: 'Ошибка соединения: ' + err.message });
                    });

                    testReq.on('timeout', function () {
                        testReq.destroy();
                        res.json({ ok: false, error: 'Превышено время ожидания ответа (таймаут 15 сек)' });
                    });

                    testReq.write(payload);
                    testReq.end();
                } catch (e) {
                    res.json({ ok: false, error: e.message });
                }
            });
        }));

        // 14. Add tag to node in MeshCentral database
        app.post('/plugin/multideploy/api/add-tag', withAdminAuth(function (req, res) {
            var body = '';
            req.on('data', function (c) { body += c; });
            req.on('end', function () {
                try {
                    var data = JSON.parse(body || '{}');
                    addNodeTagToDb(data.nodeId, data.tag, function (result) {
                        if (result.statusCode) res.status(result.statusCode);
                        res.json(result);
                    });
                } catch (e) {
                    res.status(500).json({ ok: false, error: e.message });
                }
            });
        }));
        return true;
    }

    function validateZipEntryPointServer(entryPoint) {
        var ep = String(entryPoint || '').trim().replace(/\\/g, '/');
        if (!ep || ep.indexOf('..') !== -1 || ep.indexOf(':') !== -1 || ep.charAt(0) === '/' || /[\x00-\x1f"';|&<>`$]/.test(ep)) {
            return { ok: false, error: 'Небезопасный путь entryPoint внутри ZIP' };
        }
        if (!/\.(exe|msi|ps1|bat|cmd)$/i.test(ep)) {
            return { ok: false, error: 'Неподдерживаемое расширение entryPoint (допустимы .exe, .msi, .ps1, .bat, .cmd)' };
        }
        return { ok: true, entryPoint: ep };
    }

    function createAndStartServerJob(params, serverUrl) {
        var fileId = params.fileId;
        if (!isValidFileId(fileId)) {
            return { ok: false, statusCode: 400, error: 'Некорректный fileId' };
        }
        var fileName = String(params.fileName || 'package.bin');
        var filePath = path.join(filesStorageDir, fileId);
        if (!fs.existsSync(filePath)) {
            return { ok: false, statusCode: 400, error: 'Файл не найден на сервере' };
        }

        if (params.isZip || /\.zip$/i.test(fileName)) {
            var epCheck = validateZipEntryPointServer(params.entryPoint);
            if (!epCheck.ok) {
                return { ok: false, statusCode: 400, error: epCheck.error };
            }
        }

        var fileStat = fs.statSync(filePath);
        var fileSize = fileStat.size;
        var targetNodeIds = Array.isArray(params.targets) ? params.targets : [];
        if (targetNodeIds.length === 0) {
            return { ok: false, statusCode: 400, error: 'Не выбраны целевые компьютеры' };
        }

        var waitOfflineHours = Math.max(0, parseInt(params.waitOfflineHours, 10) || 0);
        var canaryCount = Math.max(0, Math.min(3, parseInt(params.canaryCount, 10) || 0));
        var canaryPhase = (canaryCount > 0 && targetNodeIds.length > canaryCount) ? 'running' : null;
        var jobId = 'job_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');

        var job = {
            jobId: jobId,
            fileId: fileId,
            fileName: fileName,
            fileSize: fileSize,
            mode: params.mode === 'script' ? 'script' : 'install',
            destPath: params.destPath || '',
            runAfter: params.runAfter !== undefined ? !!params.runAfter : true,
            runArgs: params.runArgs || '',
            runAsUser: params.runAsUser ? 1 : 0,
            overwrite: params.overwrite !== false,
            expectedName: params.expectedName || '',
            expectedVersion: params.expectedVersion || '',
            expectedFile: params.expectedFile || '',
            expectedOutput: params.expectedOutput || '',
            failOnStderr: !!params.failOnStderr,
            scriptTimeout: parseInt(params.scriptTimeout, 10) || 120,
            upgradeMode: !!params.upgradeMode,
            autoClean: params.autoClean !== false,
            isZip: !!(params.isZip || /\.zip$/i.test(fileName)),
            entryPoint: params.entryPoint || '',
            preflight: !!params.preflight,
            blockingProcesses: params.blockingProcesses || '',
            blockingAction: params.blockingAction || 'skip',
            tag: String(params.tag || '').trim(),
            useAi: params.useAi !== false,
            maxRetries: Math.max(0, Math.min(5, parseInt(params.maxRetries, 10) || 2)),
            maxConcurrent: Math.max(1, Math.min(20, parseInt(params.maxConcurrent, 10) || 3)),
            activeTransfers: 0,
            waitOfflineHours: waitOfflineHours,
            offlineDeadline: waitOfflineHours > 0 ? (Date.now() + waitOfflineHours * 3600 * 1000) : 0,
            canaryCount: canaryCount,
            canaryPhase: canaryPhase,
            canaryNodeIds: canaryPhase ? targetNodeIds.slice(0, canaryCount) : [],
            serverUrl: params.serverUrl || serverUrl || 'http://127.0.0.1',
            startTime: Date.now(),
            endTime: null,
            status: 'in_progress',
            totalCount: targetNodeIds.length,
            successCount: 0,
            failCount: 0,
            nodes: {}
        };

        targetNodeIds.forEach(function (nodeId) {
            var agent = getAgent(nodeId);
            var isOnline = !!agent;
            var initialStatus = isOnline ? 'queued' : (waitOfflineHours > 0 ? 'waiting_online' : 'failed');
            job.nodes[nodeId] = {
                nodeId: nodeId,
                name: (params.nodeNames && params.nodeNames[nodeId]) || (agent && agent.node && agent.node.name) || nodeId,
                os: (params.nodeOS && params.nodeOS[nodeId]) || (agent && agent.node && agent.node.os) || 'Unknown',
                ip: (params.nodeIPs && params.nodeIPs[nodeId]) || (agent && agent.remoteAddress) || '',
                token: crypto.randomBytes(16).toString('hex'),
                status: initialStatus,
                stageText: initialStatus === 'waiting_online' ? 'Ожидание выхода в сеть' : (initialStatus === 'failed' ? 'Компьютер не в сети' : 'В очереди'),
                progress: 0,
                bytesTransferred: 0,
                speed: 0,
                attempts: 1,
                exitCode: null,
                error: initialStatus === 'failed' ? 'Компьютер не в сети (агент отключен)' : null,
                tagAdded: false,
                lastActivity: Date.now()
            };
        });

        activeJobs[jobId] = job;
        saveActiveJobs();
        scheduleServerJob(job);
        broadcastToAdmins({ event: 'jobProgress', job: sanitizeJobForClient(job) });
        return { ok: true, job: job };
    }

    function scheduleServerJob(job) {
        if (!job || job.status === 'cancelled' || job.status === 'paused_canary') return;

        while ((job.activeTransfers || 0) < (job.maxConcurrent || 3)) {
            var candidateIds = (job.canaryPhase === 'running' && Array.isArray(job.canaryNodeIds))
                ? job.canaryNodeIds
                : Object.keys(job.nodes);
            var nextNodeId = null;
            for (var ci = 0; ci < candidateIds.length; ci++) {
                var id = candidateIds[ci];
                if (job.nodes[id] && job.nodes[id].status === 'queued') {
                    nextNodeId = id;
                    break;
                }
            }
            if (!nextNodeId) break;

            var nodeEntry = job.nodes[nextNodeId];
            if (!getAgent(nextNodeId)) {
                if (job.waitOfflineHours > 0) {
                    nodeEntry.status = 'waiting_online';
                    nodeEntry.stageText = 'Ожидание выхода в сеть';
                } else {
                    nodeEntry.status = 'failed';
                    nodeEntry.error = 'Компьютер не в сети (агент отключен)';
                }
                continue;
            }

            job.activeTransfers = (job.activeTransfers || 0) + 1;
            nodeEntry.status = 'downloading';
            nodeEntry.stageText = 'Отправка команды агенту';
            nodeEntry.lastActivity = Date.now();
            dispatchNodeDeploy(job, nextNodeId, job.serverUrl);
        }

        if (job.canaryPhase === 'running' && (job.activeTransfers || 0) === 0) {
            var canaryPending = false;
            var canarySucceeded = 0;
            for (var k = 0; k < job.canaryNodeIds.length; k++) {
                var cn = job.nodes[job.canaryNodeIds[k]];
                if (!cn) continue;
                if (cn.status === 'queued' || cn.status === 'downloading' || cn.status === 'running' || cn.status === 'probing' || cn.status === 'verifying') {
                    canaryPending = true;
                    break;
                }
                if (cn.status === 'completed') canarySucceeded++;
            }
            if (!canaryPending) {
                if (canarySucceeded > 0) {
                    job.canaryPhase = 'passed';
                    saveActiveJobs();
                    return scheduleServerJob(job);
                } else {
                    job.canaryPhase = 'paused';
                    job.status = 'paused_canary';
                    saveActiveJobs();
                    broadcastToAdmins({ event: 'jobProgress', job: sanitizeJobForClient(job) });
                    return;
                }
            }
        }

        saveActiveJobs();
        checkJobDone(job);
    }

    function handleServerNodeReport(job, node, report, doneCb) {
        if (!job || !node) {
            if (doneCb) doneCb();
            return;
        }
        var wasActive = (node.status === 'downloading' || node.status === 'running' || node.status === 'probing' || node.status === 'verifying');
        if (wasActive) {
            job.activeTransfers = Math.max(0, (job.activeTransfers || 1) - 1);
        }

        node.exitCode = report.exitCode !== undefined ? report.exitCode : null;
        node.error = report.error || null;
        node.wrapperResult = report.wrapperResult || report.result || null;
        node.lastActivity = Date.now();

        if (report.status === 'completed') {
            node.status = 'completed';
            node.progress = 100;
            node.stageText = 'Готово';
        } else {
            node.status = 'failed';
            node.stageText = 'Ошибка';
        }

        function afterTag() {
            saveActiveJobs();
            broadcastToAdmins({ event: 'jobProgress', job: sanitizeJobForClient(job) });
            scheduleServerJob(job);
            if (doneCb) doneCb();
        }

        if (node.status === 'completed' && job.tag && !node.tagAdded) {
            addNodeTagToDb(node.nodeId, job.tag, function (tagRes) {
                if (tagRes && tagRes.ok) node.tagAdded = true;
                afterTag();
            });
        } else {
            afterTag();
        }
    }

    function processWaitingOnlineForNode(nodeId) {
        if (!nodeId) return;
        var now = Date.now();
        for (var jobId in activeJobs) {
            var job = activeJobs[jobId];
            if (!job || job.status !== 'in_progress') continue;
            if (job.offlineDeadline && now > job.offlineDeadline) continue;
            var node = job.nodes && job.nodes[nodeId];
            if (node && node.status === 'waiting_online') {
                node.status = 'queued';
                node.stageText = 'В сети — запуск доставки';
                node.lastActivity = now;
                node.token = crypto.randomBytes(16).toString('hex');
                saveActiveJobs();
                scheduleServerJob(job);
            }
        }
    }

    function resumeActiveJobsOnStartup() {
        for (var jobId in activeJobs) {
            var job = activeJobs[jobId];
            if (job && job.status === 'in_progress') {
                scheduleServerJob(job);
            }
        }
    }

    // Dispatch deploy command to a single agent
    function dispatchNodeDeploy(job, nodeId, serverUrl) {
        var nodeEntry = job.nodes[nodeId];
        var agent = getAgent(nodeId);

        if (!agent) {
            job.activeTransfers = Math.max(0, (job.activeTransfers || 1) - 1);
            if (job.waitOfflineHours > 0) {
                nodeEntry.status = 'waiting_online';
                nodeEntry.stageText = 'Ожидание выхода в сеть';
            } else {
                nodeEntry.status = 'failed';
                nodeEntry.error = 'Компьютер не в сети (агент отключен)';
            }
            saveActiveJobs();
            checkJobDone(job);
            return;
        }

        var isWindows = (nodeEntry.os && nodeEntry.os.toLowerCase().indexOf('win') !== -1);
        var destPath = job.destPath;
        var fileName = job.fileName;

        if (!destPath || destPath.trim() === '') {
            destPath = isWindows ? ('C:\\Temp\\' + fileName) : ('/tmp/' + fileName);
        } else {
            if (destPath.endsWith('\\') || destPath.endsWith('/')) {
                destPath += fileName;
            }
        }

        var downloadUrl = serverUrl + '/plugin/multideploy/dl?job=' + encodeURIComponent(job.jobId) + '&node=' + encodeURIComponent(nodeId) + '&token=' + encodeURIComponent(nodeEntry.token);
        var reportUrl = serverUrl + '/plugin/multideploy/report';
        var runAfter = job.runAfter ? '1' : '0';
        var runArgs = (job.runArgs || '').replace(/'/g, "''");
        var runAsUser = job.runAsUser ? 1 : 0;

        var cmdString = '';

        if (isWindows) {
            var psScript = [
                "$ErrorActionPreference = 'Stop';",
                "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288 } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 };",
                "[System.Net.ServicePointManager]::ServerCertificateValidationCallback = {$true};",
                "$dest = '" + destPath.replace(/'/g, "''") + "';",
                "$dir = Split-Path $dest;",
                "if ($dir -and !(Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null };",
                "try {",
                "  $wc = New-Object System.Net.WebClient;",
                "  $wc.DownloadFile('" + downloadUrl + "', $dest);",
                "  $ec = 0;",
                "  if ('" + runAfter + "' -eq '1') {",
                "    $dl = $dest.ToLower();",
                "    $ra = '" + runArgs + "';",
                "    if ($dl.EndsWith('.ps1')) {",
                "      $psArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"' + $dest + '\"' + $(if ($ra) { ' ' + $ra } else { '' });",
                "      $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $psArgs -Wait -PassThru -WindowStyle Hidden;",
                "    } elseif ($dl.EndsWith('.bat') -or $dl.EndsWith('.cmd')) {",
                "      $cmdArgs = '/d /s /c \"\"' + $dest + '\"' + $(if ($ra) { ' ' + $ra } else { '' }) + '\"';",
                "      $p = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdArgs -Wait -PassThru -WindowStyle Hidden;",
                "    } else {",
                "      $p = if ($ra) { Start-Process -FilePath $dest -ArgumentList $ra -Wait -PassThru -WindowStyle Hidden } else { Start-Process -FilePath $dest -Wait -PassThru -WindowStyle Hidden };",
                "    }",
                "    $ec = $p.ExitCode;",
                "  };",
                "  $payload = @{ job = '" + job.jobId + "'; node = '" + nodeId + "'; token = '" + nodeEntry.token + "'; status = 'completed'; exitCode = $ec; bytes = (Get-Item $dest).Length } | ConvertTo-Json;",
                "  Invoke-RestMethod -Uri '" + reportUrl + "' -Method POST -Body $payload -ContentType 'application/json' | Out-Null;",
                "} catch {",
                "  $err = $_.Exception.Message;",
                "  $payload = @{ job = '" + job.jobId + "'; node = '" + nodeId + "'; token = '" + nodeEntry.token + "'; status = 'failed'; error = $err } | ConvertTo-Json;",
                "  try { Invoke-RestMethod -Uri '" + reportUrl + "' -Method POST -Body $payload -ContentType 'application/json' | Out-Null; } catch {}",
                "}"
            ].join(' ');

            cmdString = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + psScript.replace(/"/g, '\\"') + '"';
        } else {
            var safeDest = destPath.replace(/"/g, '\\"');
            cmdString = [
                'dest="' + safeDest + '";',
                'mkdir -p "$(dirname "$dest")" 2>/dev/null;',
                'if (curl -k -fsSL "' + downloadUrl + '" -o "$dest" || wget --no-check-certificate -q "' + downloadUrl + '" -O "$dest"); then',
                '  ec=0;',
                '  if [ "' + runAfter + '" = "1" ]; then',
                '    chmod +x "$dest" 2>/dev/null;',
                '    "$dest" ' + runArgs + '; ec=$?;',
                '  fi;',
                '  curl -k -s -X POST -H "Content-Type: application/json" -d \'{"job":"' + job.jobId + '","node":"' + nodeId + '","token":"' + nodeEntry.token + '","status":"completed","exitCode":\'$ec\'}\' "' + reportUrl + '" >/dev/null 2>&1;',
                'else',
                '  curl -k -s -X POST -H "Content-Type: application/json" -d \'{"job":"' + job.jobId + '","node":"' + nodeId + '","token":"' + nodeEntry.token + '","status":"failed","error":"Загрузка не удалась"}\' "' + reportUrl + '" >/dev/null 2>&1;',
                'fi'
            ].join(' ');
        }

        try {
            var msg = JSON.stringify({
                action: 'runcommands',
                cmds: cmdString,
                runAsUser: runAsUser
            });
            agent.send(msg);
        } catch (e) {
            job.activeTransfers = Math.max(0, (job.activeTransfers || 1) - 1);
            nodeEntry.status = 'failed';
            nodeEntry.error = 'Ошибка отправки команды агенту: ' + e.message;
            saveActiveJobs();
            checkJobDone(job);
        }
    }

    function checkJobDone(job) {
        if (!job || job.status === 'paused_canary') return;
        var allDone = true;
        for (var n in job.nodes) {
            var st = job.nodes[n].status;
            if (st === 'queued' || st === 'downloading' || st === 'running' || st === 'waiting_online' || st === 'probing' || st === 'verifying') {
                allDone = false;
                break;
            }
        }
        if (allDone) finalizeJob(job);
    }

    function getSafeSettingsObj() {
        var copy = Object.assign({}, pluginSettings);
        copy.aiApiKey = copy.aiApiKey ? ('***' + copy.aiApiKey.slice(-4)) : '';
        return copy;
    }

    function callAiHttp(opts, cb) {
        try {
            var baseUrl = (opts.aiBaseUrl || pluginSettings.aiBaseUrl || 'https://ai.starimg.ru/v1').replace(/\/+$/, '');
            var rawKey = (typeof opts.aiApiKey === 'string' && opts.aiApiKey.indexOf('***') !== 0) ? opts.aiApiKey : '';
            var apiKey = rawKey || pluginSettings.aiApiKey || '';
            var model = opts.model || pluginSettings.aiModel || 'gpt-6.2-sol';
            var payload = JSON.stringify({
                model: model,
                messages: opts.messages || [],
                temperature: opts.temperature !== undefined ? opts.temperature : 0.1,
                max_tokens: opts.max_tokens || 2048
            });
            var urlObj = new URL(baseUrl + '/chat/completions');
            var isHttps = urlObj.protocol === 'https:';
            var httpMod = isHttps ? https : http;
            var startTime = Date.now();
            var req = httpMod.request({
                hostname: urlObj.hostname,
                port: urlObj.port || (isHttps ? 443 : 80),
                path: urlObj.pathname + (urlObj.search || ''),
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + apiKey,
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: opts.timeoutMs || ((pluginSettings.aiVerificationTimeout || 180) * 1000)
            }, function (res) {
                var body = '';
                res.on('data', function (d) { body += d; });
                res.on('end', function () {
                    var latency = Date.now() - startTime;
                    try {
                        var parsed = JSON.parse(body);
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            cb(null, { ok: true, statusCode: res.statusCode, latencyMs: latency, model: model, data: parsed });
                        } else {
                            var msg = (parsed && parsed.error && parsed.error.message) ? parsed.error.message : ('HTTP ' + res.statusCode);
                            cb(null, { ok: false, statusCode: res.statusCode, latencyMs: latency, error: msg, raw: parsed });
                        }
                    } catch (pe) {
                        cb(null, { ok: false, statusCode: res.statusCode, latencyMs: latency, error: 'Ошибка парсинга ответа ИИ: ' + pe.message, raw: body });
                    }
                });
            });
            req.on('error', function (err) {
                cb(null, { ok: false, statusCode: 502, error: 'Ошибка соединения с сервером ИИ: ' + err.message });
            });
            req.on('timeout', function () {
                req.destroy();
                cb(null, { ok: false, statusCode: 504, error: 'Превышено время ожидания ответа ИИ' });
            });
            req.write(payload);
            req.end();
        } catch (e) {
            cb(null, { ok: false, statusCode: 500, error: e.message });
        }
    }

    function addNodeTagToDb(nodeId, tag, cb) {
        var tagTrimmed = (tag || '').trim();
        if (!nodeId || !tagTrimmed) {
            return cb({ ok: false, statusCode: 400, error: 'nodeId и tag обязательны' });
        }
        if (obj.meshServer && obj.meshServer.db && typeof obj.meshServer.db.Get === 'function' && typeof obj.meshServer.db.Set === 'function') {
            obj.meshServer.db.Get(nodeId, function (err, nodes) {
                if (err || !nodes || nodes.length === 0) {
                    return cb({ ok: false, error: 'Компьютер не найден в базе данных MeshCentral' });
                }
                var node = nodes[0];
                node.tags = node.tags || [];
                if (node.tags.indexOf(tagTrimmed) === -1) {
                    node.tags.push(tagTrimmed);
                    node.tags.sort();
                    obj.meshServer.db.Set(node);
                    if (typeof obj.meshServer.DispatchEvent === 'function') {
                        var web = obj.meshServer.webserver;
                        var targets = (web && typeof web.CreateNodeDispatchTargets === 'function')
                            ? web.CreateNodeDispatchTargets(node.meshid, node._id)
                            : ['*', node.meshid, node._id];
                        var safeNode = (web && typeof web.CloneSafeNode === 'function') ? web.CloneSafeNode(node) : node;
                        obj.meshServer.DispatchEvent(targets, obj, {
                            etype: 'node',
                            action: 'changenode',
                            nodeid: node._id,
                            node: safeNode,
                            msg: 'Device tags changed'
                        });
                    }
                }
                return cb({ ok: true, tags: node.tags, added: true });
            });
        } else {
            return cb({ ok: true, simulated: true, tags: [tagTrimmed] });
        }
    }

    function sendToClient(client, data) {
        if (!client) return;
        var payload = Object.assign({
            action: 'plugin',
            plugin: 'multideploy',
            method: 'onMultiDeployMessage'
        }, data);
        try {
            if (client.ws && typeof client.ws.send === 'function') {
                client.ws.send(JSON.stringify(payload));
            } else if (typeof client.send === 'function') {
                client.send(JSON.stringify(payload));
            }
        } catch (e) {
            console.log('[MultiDeploy] sendToClient error:', e.message);
        }
    }

    // WebSocket RPC handler (works reliably even after hot plugin upgrades without server restart)
    obj.serveraction = function (cmd, client) {
        if (!client || !client.user) return;
        registerConnectedClient(client);
        var sessionToken = issueApiToken(client.user);
        var action = cmd && cmd.pluginaction;
        var requestId = cmd && cmd.requestId;

        if (action === 'getApiToken') {
            return sendToClient(client, { requestId: requestId, ok: true, apiToken: sessionToken });
        }

        if (action === 'getSettings') {
            return sendToClient(client, { requestId: requestId, ok: true, settings: getSafeSettingsObj(), apiToken: sessionToken });
        }

        if (action === 'saveSettings') {
            var s = Object.assign({}, cmd.settings || {});
            if (typeof s.aiApiKey === 'string' && s.aiApiKey.indexOf('***') === 0) {
                delete s.aiApiKey;
            }
            saveSettings(s);
            return sendToClient(client, { requestId: requestId, ok: true, settings: getSafeSettingsObj() });
        }

        if (action === 'aiTest') {
            return callAiHttp({
                aiBaseUrl: cmd.aiBaseUrl,
                aiApiKey: cmd.aiApiKey,
                model: cmd.aiModel,
                messages: [{ role: 'user', content: 'Ответь одним словом: РАБОТАЕТ' }],
                temperature: 0.1,
                max_tokens: 30,
                timeoutMs: 15000
            }, function (_err, result) {
                if (result.ok) {
                    var reply = (result.data && result.data.choices && result.data.choices[0] && result.data.choices[0].message && result.data.choices[0].message.content) || 'РАБОТАЕТ';
                    sendToClient(client, { requestId: requestId, ok: true, latencyMs: result.latencyMs, reply: reply.trim(), model: result.model });
                } else {
                    sendToClient(client, { requestId: requestId, ok: false, latencyMs: result.latencyMs, error: result.error });
                }
            });
        }

        if (action === 'aiChat') {
            return callAiHttp({
                model: cmd.model,
                messages: cmd.messages || [],
                temperature: cmd.temperature,
                max_tokens: cmd.max_tokens
            }, function (_err, result) {
                sendToClient(client, Object.assign({ requestId: requestId }, result));
            });
        }

        if (action === 'addTag') {
            return addNodeTagToDb(cmd.nodeId, cmd.tag, function (result) {
                sendToClient(client, Object.assign({ requestId: requestId }, result));
            });
        }

        if (action === 'webSearchSilentArgs') {
            return searchSilentInstallOnline(cmd.query || '', function (result) {
                sendToClient(client, Object.assign({ requestId: requestId }, result));
            });
        }

        if (action === 'listScripts') {
            return sendToClient(client, { requestId: requestId, ok: true, scripts: ensureScriptsLibrary() });
        }

        if (action === 'saveScript') {
            var input = (cmd && cmd.script && typeof cmd.script === 'object') ? cmd.script : (cmd || {});
            var sName = String(input.name || '').trim();
            var sCode = String(input.code || '');
            var sLang = String(input.lang || 'ps1').toLowerCase();
            if (sLang !== 'ps1' && sLang !== 'cmd' && sLang !== 'sh') sLang = 'ps1';
            if (!sName || !sCode.trim()) {
                return sendToClient(client, { requestId: requestId, ok: false, error: 'Укажите название и код скрипта' });
            }
            var rawFileName = String(input.fileName || sName).trim().replace(/[\\/:*?"<>|]/g, '_');
            if (!rawFileName) rawFileName = 'script';
            if (!/\.(ps1|bat|cmd|sh)$/i.test(rawFileName)) rawFileName += '.' + sLang;

            var scripts = ensureScriptsLibrary();
            var sId = input.id ? String(input.id).trim() : '';
            var existingIdx = sId ? scripts.findIndex(function (x) { return x.id === sId; }) : -1;
            var entry;
            if (existingIdx !== -1) {
                entry = Object.assign({}, scripts[existingIdx], {
                    name: sName,
                    fileName: rawFileName,
                    lang: sLang,
                    description: String(input.description || scripts[existingIdx].description || ''),
                    code: sCode,
                    updatedAt: Date.now()
                });
                scripts[existingIdx] = entry;
            } else {
                entry = {
                    id: sId || ('scr_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex')),
                    name: sName,
                    fileName: rawFileName,
                    lang: sLang,
                    description: String(input.description || ''),
                    builtin: false,
                    code: sCode,
                    updatedAt: Date.now()
                };
                scripts.push(entry);
            }
            if (!saveScriptsLibrary(scripts)) {
                return sendToClient(client, { requestId: requestId, ok: false, error: 'Не удалось сохранить scripts.json' });
            }
            return sendToClient(client, { requestId: requestId, ok: true, script: entry, scripts: scripts });
        }

        if (action === 'deleteScript') {
            var delId = String((cmd && cmd.id) || '').trim();
            if (!delId) {
                return sendToClient(client, { requestId: requestId, ok: false, error: 'Не указан id скрипта' });
            }
            var currentScripts = ensureScriptsLibrary();
            var nextScripts = currentScripts.filter(function (x) { return x.id !== delId; });
            if (nextScripts.length === currentScripts.length) {
                return sendToClient(client, { requestId: requestId, ok: false, error: 'Скрипт не найден' });
            }
            if (!saveScriptsLibrary(nextScripts)) {
                return sendToClient(client, { requestId: requestId, ok: false, error: 'Не удалось обновить scripts.json' });
            }
            return sendToClient(client, { requestId: requestId, ok: true, deletedId: delId, scripts: nextScripts });
        }
    };

    function fetchJsonGet(targetUrl, timeoutMs, cb) {
        try {
            var parsedUrl = new URL(targetUrl);
            var httpMod = parsedUrl.protocol === 'http:' ? http : https;
            var req = httpMod.get(targetUrl, {
                headers: { 'User-Agent': 'MeshCentral-MultiDeploy/2.6', 'Accept': 'application/json' },
                timeout: timeoutMs || 4000
            }, function (res) {
                var data = '';
                res.on('data', function (c) {
                    if (data.length < 200000) data += c;
                });
                res.on('end', function () {
                    try {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            cb(null, JSON.parse(data));
                        } else {
                            cb(new Error('HTTP ' + res.statusCode));
                        }
                    } catch (e) { cb(e); }
                });
            });
            req.on('error', cb);
            req.on('timeout', function () { req.destroy(); cb(new Error('timeout')); });
        } catch (e) { cb(e); }
    }

    function searchSilentInstallOnline(rawQuery, cb) {
        var cleanQuery = String(rawQuery || '')
            .replace(/\.(exe|msi|bat|cmd|ps1|zip)$/i, '')
            .replace(/(?:^|[\s_\-])v?\d+(?:\.\d+)+(?=$|[\s_\-])/gi, ' ')
            .replace(/[_\-.]+/g, ' ')
            .replace(/\b(setup|install|installer|x64|x86|win32|win64)\b/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        if (!cleanQuery) return cb({ ok: true, query: '', results: [] });

        var qEnc = encodeURIComponent(cleanQuery);
        var silentHqBase = String((parent && parent.silentInstallHqBaseUrl) || pluginSettings.silentInstallHqBaseUrl || 'https://silentinstallhq.com').replace(/\/+$/, '');
        var wingetBase = String((parent && parent.wingetBaseUrl) || pluginSettings.wingetBaseUrl || 'https://api.winget.run').replace(/\/+$/, '');
        var results = [];
        var pending = 2;

        function doneOne() {
            pending--;
            if (pending === 0) {
                cb({ ok: true, query: cleanQuery, results: results });
            }
        }

        // Source 1: SilentInstallHQ WordPress JSON API
        fetchJsonGet(silentHqBase + '/wp-json/wp/v2/posts?search=' + qEnc + '&per_page=2&_fields=title,excerpt,content,link', 4000, function (err, posts) {
            if (!err && Array.isArray(posts)) {
                posts.forEach(function (p) {
                    var title = (p.title && p.title.rendered) ? p.title.rendered.replace(/<[^>]+>/g, '').trim() : '';
                    var body = (p.content && p.content.rendered) ? p.content.rendered.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
                    var flags = body.match(/(\/[A-Za-z]+(?:=[^\s,;]+)?|--[a-zA-Z0-9-]+|-y\b|\/v"[^"]+")/g) || [];
                    var uniqueFlags = [];
                    flags.forEach(function (f) { if (uniqueFlags.indexOf(f) === -1 && uniqueFlags.length < 10) uniqueFlags.push(f); });
                    results.push({
                        source: 'SilentInstallHQ',
                        title: title,
                        link: p.link || '',
                        flagsFound: uniqueFlags,
                        snippet: body.slice(0, 500)
                    });
                });
            }
            doneOne();
        });

        // Source 2: Winget.run JSON API (Microsoft winget-pkgs index)
        fetchJsonGet(wingetBase + '/v2/packages?query=' + qEnc, 4000, function (err, wg) {
            if (!err && wg && Array.isArray(wg.Packages)) {
                wg.Packages.slice(0, 2).forEach(function (pkg) {
                    var latest = pkg.Latest || {};
                    results.push({
                        source: 'Winget',
                        id: pkg.Id || '',
                        title: (latest.Name || pkg.Id || '') + (latest.Publisher ? (' (' + latest.Publisher + ')') : ''),
                        tags: latest.Tags || [],
                        snippet: (latest.Description || '').slice(0, 250)
                    });
                });
            }
            doneOne();
        });
    }

    // Admin request handler
    obj.handleAdminReq = function (req, res, user) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h3>MeshCentral Multi-Device File Deployer Plugin is running.</h3>');
    };

    // Exported Web UI Hooks
    obj.exports = [
        'onWebUIStartupEnd',
        'registerPluginTab',
        'onDeviceRefreshEnd',
        'onMultiDeployMessage'
    ];

    // ==========================================
    // CLIENT-SIDE CODE (Runs inside Web Browser)
    // ==========================================

    obj.onWebUIStartupEnd = function () {
        if (window._multideploy_injected) return;
        window._multideploy_injected = true;

        var css = document.createElement('style');
        css.id = 'multideploy-styles';
        css.innerHTML = `
            #multideploy-btn {
                margin-left: 4px;
            }
            .md-modal-overlay {
                position: fixed;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(0, 0, 0, 0.7);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 99999;
                backdrop-filter: blur(3px);
            }
            .md-modal {
                background: #1e293b;
                color: #f1f5f9;
                width: 920px;
                max-width: 95vw;
                max-height: 90vh;
                border-radius: 12px;
                display: flex;
                flex-direction: column;
                box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 8px 10px -6px rgba(0, 0, 0, 0.5);
                border: 1px solid #334155;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                overflow: hidden;
            }
            .md-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 16px 20px;
                background: #0f172a;
                border-bottom: 1px solid #334155;
            }
            .md-header h2 {
                margin: 0;
                font-size: 18px;
                font-weight: 600;
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .md-close {
                background: transparent;
                border: none;
                color: #94a3b8;
                font-size: 20px;
                cursor: pointer;
                padding: 4px 8px;
                border-radius: 4px;
            }
            .md-close:hover { color: #f87171; background: #334155; }
            .md-tabs {
                display: flex;
                background: #0f172a;
                border-bottom: 1px solid #334155;
                padding: 0 16px;
            }
            .md-tab {
                padding: 10px 16px;
                cursor: pointer;
                border-bottom: 2px solid transparent;
                color: #94a3b8;
                font-size: 14px;
                font-weight: 500;
                transition: all 0.2s;
            }
            .md-tab.active {
                color: #38bdf8;
                border-bottom-color: #38bdf8;
                font-weight: 600;
            }
            .md-content {
                padding: 20px;
                overflow-y: auto;
                flex: 1;
            }
            .md-section-title {
                font-size: 14px;
                font-weight: 600;
                color: #94a3b8;
                text-transform: uppercase;
                letter-spacing: 0.5px;
                margin: 0 0 10px 0;
            }
            .md-card {
                background: #0f172a;
                border: 1px solid #334155;
                border-radius: 8px;
                padding: 14px;
                margin-bottom: 16px;
            }
            .md-filter-row {
                display: flex;
                gap: 10px;
                margin-bottom: 12px;
                align-items: center;
            }
            .md-input, .md-select {
                background: #1e293b;
                border: 1px solid #475569;
                color: #f1f5f9;
                padding: 8px 12px;
                border-radius: 6px;
                font-size: 13px;
                outline: none;
            }
            .md-input:focus, .md-select:focus { border-color: #38bdf8; }
            .md-nodes-table-wrap {
                max-height: 200px;
                overflow-y: auto;
                border: 1px solid #334155;
                border-radius: 6px;
            }
            .md-table {
                width: 100%;
                border-collapse: collapse;
                font-size: 13px;
            }
            .md-table th {
                background: #1e293b;
                color: #94a3b8;
                text-align: left;
                padding: 8px 12px;
                font-weight: 600;
                position: sticky;
                top: 0;
                z-index: 10;
            }
            .md-table td {
                padding: 8px 12px;
                border-bottom: 1px solid #1e293b;
            }
            .md-table tr:hover { background: #1e293b; }
            .md-badge {
                display: inline-block;
                padding: 2px 8px;
                border-radius: 12px;
                font-size: 11px;
                font-weight: 600;
            }
            .md-badge-online { background: #065f46; color: #34d399; }
            .md-badge-offline { background: #374151; color: #9ca3af; }
            .md-badge-completed { background: #065f46; color: #34d399; }
            .md-badge-downloading { background: #1e3a8a; color: #60a5fa; }
            .md-badge-failed { background: #7f1d1d; color: #f87171; }
            .md-badge-queued { background: #78350f; color: #fbbf24; }
            .md-badge-verifying { background: #581c87; color: #d8b4fe; }
            .md-badge-remediating { background: #7c2d12; color: #fdba74; }
            .md-badge-running { background: #1e3a8a; color: #93c5fd; }
            .md-badge-tagged { background: #115e59; color: #5eead4; }
            .md-btn-ai { background: linear-gradient(135deg, #0284c7, #7c3aed); }
            .md-btn-ai:hover { background: linear-gradient(135deg, #0369a1, #6d28d9); }
            .md-ai-log {
                background: #090d16;
                border: 1px solid #1e293b;
                border-radius: 6px;
                padding: 10px;
                font-family: Consolas, monospace;
                font-size: 11px;
                color: #cbd5e1;
                max-height: 180px;
                overflow-y: auto;
                white-space: pre-wrap;
                line-height: 1.4;
            }
            .md-ai-report-box {
                background: #0f172a;
                border: 1px solid #38bdf8;
                border-radius: 8px;
                padding: 16px;
                margin-top: 16px;
                line-height: 1.5;
                font-size: 13px;
                color: #e2e8f0;
            }
            .md-ai-report-box h3 { margin-top: 0; color: #38bdf8; }
            .md-ai-report-box ul { margin: 8px 0; padding-left: 20px; }
            .md-ai-report-box li { margin-bottom: 4px; }
            .md-stat-card {
                background: #1e293b;
                padding: 8px;
                border-radius: 6px;
                border: 2px solid transparent;
                cursor: pointer;
                transition: border-color 0.15s, background 0.15s, transform 0.1s;
                user-select: none;
            }
            .md-stat-card:hover {
                background: #273549;
                border-color: #475569;
            }
            .md-stat-card.md-stat-active {
                background: #263449;
                border-color: #38bdf8;
                box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.35);
            }
            .md-stat-card.md-stat-active[data-filter="progress"] { border-color: #60a5fa; }
            .md-stat-card.md-stat-active[data-filter="completed"] { border-color: #34d399; }
            .md-stat-card.md-stat-active[data-filter="failed"] { border-color: #f87171; }
            .md-link-btn {
                background: none;
                border: none;
                padding: 0;
                margin-left: 4px;
                color: #38bdf8;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                text-decoration: underline;
            }
            .md-link-btn:hover { color: #7dd3fc; }
            .md-dropzone {
                border: 2px dashed #475569;
                border-radius: 8px;
                padding: 20px;
                text-align: center;
                cursor: pointer;
                transition: border-color 0.2s, background 0.2s;
            }
            .md-dropzone:hover, .md-dropzone.dragover {
                border-color: #38bdf8;
                background: rgba(56, 189, 248, 0.05);
            }
            .md-progress-bar-bg {
                background: #334155;
                border-radius: 6px;
                height: 10px;
                overflow: hidden;
                position: relative;
            }
            .md-progress-bar-fill {
                background: linear-gradient(90deg, #38bdf8, #10b981);
                height: 100%;
                width: 0%;
                transition: width 0.3s ease;
            }
            .md-btn {
                background: #2563eb;
                color: #ffffff;
                border: none;
                padding: 8px 16px;
                border-radius: 6px;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s;
            }
            .md-btn:hover { background: #1d4ed8; }
            .md-btn-success { background: #10b981; }
            .md-btn-success:hover { background: #059669; }
            .md-btn-danger { background: #ef4444; }
            .md-btn-danger:hover { background: #dc2626; }
            .md-btn-secondary { background: #475569; }
            .md-btn-secondary:hover { background: #334155; }
            .md-footer {
                display: flex;
                justify-content: flex-end;
                gap: 10px;
                padding: 16px 20px;
                background: #0f172a;
                border-top: 1px solid #334155;
            }
        `;
        document.head.appendChild(css);

        function injectDeployButton() {
            if (document.getElementById('multideploy-btn')) return;
            var groupActionButton = document.getElementById('GroupActionButton');
            var targetBar = document.getElementById('devListToolbar')
                || document.getElementById('devicesButtonBar')
                || document.getElementById('navigationHeader')
                || document.querySelector('.page-header');

            // Use an input button so MeshCentral applies its native toolbar styling.
            if (!targetBar) return;

            var btn = document.createElement('input');
            btn.id = 'multideploy-btn';
            btn.type = 'button';
            btn.value = 'Массовая отправка файлов';
            btn.title = 'Отправить файл на несколько компьютеров одновременно';
            btn.onclick = function () {
                window.MultiDeployPlugin.openModal();
            };

            if (groupActionButton && groupActionButton.parentNode === targetBar) {
                targetBar.insertBefore(btn, groupActionButton.nextSibling);
            } else {
                targetBar.appendChild(btn);
            }
        }
        injectDeployButton();
        setInterval(injectDeployButton, 3000);

        window.MultiDeployPlugin = {
            nodes: [],
            meshes: [],
            selectedNodes: {},
            uploadedFile: null,
            activeJobId: null,
            nativeJob: null,
            nativeTransfers: {},
            pollTimer: null,
            currentTab: 'ai',
            monitorFilter: 'all',
            lastMonitorJob: null,
            nodeLoadError: null,
            expandedLogs: {},
            expandedVerdicts: {},
            pluginSettings: null,
            pendingRequests: {},

            sendServerAction: function (pluginaction, data) {
                var self = this;
                return new Promise(function (resolve, reject) {
                    var reqId = 'md_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now();
                    var timer = setTimeout(function () {
                        delete self.pendingRequests[reqId];
                        reject(new Error('Таймаут ответа сервера MeshCentral (60 сек)'));
                    }, 60000);
                    self.pendingRequests[reqId] = { resolve: resolve, reject: reject, timer: timer };
                    var payload = Object.assign({
                        action: 'plugin',
                        plugin: 'multideploy',
                        pluginaction: pluginaction,
                        requestId: reqId
                    }, data || {});
                    try {
                        var ms = (typeof meshserver !== 'undefined' && meshserver) ? meshserver : window.meshserver;
                        if (ms && typeof ms.send === 'function') {
                            ms.send(payload);
                        } else {
                            clearTimeout(timer);
                            delete self.pendingRequests[reqId];
                            reject(new Error('WebSocket соединение meshserver недоступно'));
                        }
                    } catch (e) {
                        clearTimeout(timer);
                        delete self.pendingRequests[reqId];
                        reject(e);
                    }
                });
            },

            receiveServerAction: function (message) {
                if (!message) return;
                if (message.apiToken) {
                    this.apiToken = message.apiToken;
                }
                if (message.event === 'jobProgress' || message.event === 'jobCompleted') {
                    if (message.job && this.nativeJob && this.nativeJob.jobId === message.job.jobId) {
                        this.nativeJob = message.job;
                        if (typeof this.updateMonitorUI === 'function') this.updateMonitorUI(this.nativeJob);
                    }
                    return;
                }
                if (!message.requestId) return;
                var p = this.pendingRequests[message.requestId];
                if (p) {
                    delete this.pendingRequests[message.requestId];
                    clearTimeout(p.timer);
                    p.resolve(message);
                }
            },

            apiFetch: function (url, opts) {
                var options = Object.assign({}, opts || {});
                options.headers = Object.assign({}, options.headers || {});
                if (this.apiToken) {
                    options.headers['X-MultiDeploy-Token'] = this.apiToken;
                }
                return fetch(url, options);
            },

            // Read nodes directly from MeshCentral frontend in-memory state
            getNodesFromBrowser: function () {
                var resultNodes = [];
                var resultMeshes = [];
                var nodeMap = {};

                function addNode(n, fallbackMeshId) {
                    if (!n) return;
                    var nid = n._id || n.nodeid || n.id;
                    if (!nid || nodeMap[nid]) return;
                    nodeMap[nid] = true;

                    var isOnline = false;
                    if (typeof n.conn === 'number') {
                        isOnline = (n.conn & 1) !== 0 || (n.conn & 3) !== 0;
                    } else if (n.connected !== undefined) {
                        isOnline = !!n.connected;
                    } else if (n.online !== undefined) {
                        isOnline = !!n.online;
                    } else if (n.connecttime && !n.disconnecttime) {
                        isOnline = true;
                    }

                    var osStr = n.os || (n.agent && n.agent.os) || '';
                    if (!osStr && n.desc) {
                        var d = n.desc.toLowerCase();
                        if (d.indexOf('win') !== -1) osStr = 'Windows';
                        else if (d.indexOf('linux') !== -1 || d.indexOf('ubuntu') !== -1) osStr = 'Linux';
                    }

                    resultNodes.push({
                        _id: nid,
                        name: n.name || nid,
                        meshid: n.meshid || fallbackMeshId || '',
                        os: osStr || 'Unknown',
                        osdesc: n.osdesc || n.desc || '',
                        ip: n.ip || (n.netif && n.netif[0] ? n.netif[0] : '') || '',
                        online: isOnline,
                        tags: Array.isArray(n.tags) ? n.tags.slice() : []
                    });
                }

                // 1. Check window.meshes / window.meshserver.meshes
                var rawMeshes = window.meshes || (window.meshserver && window.meshserver.meshes);
                if (rawMeshes) {
                    if (Array.isArray(rawMeshes)) {
                        rawMeshes.forEach(function (m) {
                            if (m && (m._id || m.id)) {
                                resultMeshes.push({ _id: m._id || m.id, name: m.name || m._id });
                            }
                        });
                    } else if (typeof rawMeshes === 'object') {
                        for (var mid in rawMeshes) {
                            var mObj = rawMeshes[mid];
                            if (mObj && typeof mObj === 'object') {
                                resultMeshes.push({ _id: mObj._id || mid, name: mObj.name || mid });
                            }
                        }
                    }
                }

                // 2. Check window.nodes / window.meshserver.nodes
                var rawNodes = window.nodes || (window.meshserver && window.meshserver.nodes);
                if (rawNodes) {
                    if (Array.isArray(rawNodes)) {
                        rawNodes.forEach(function (n) { addNode(n); });
                    } else if (typeof rawNodes === 'object') {
                        for (var k in rawNodes) {
                            var val = rawNodes[k];
                            if (Array.isArray(val)) {
                                val.forEach(function (sub) { addNode(sub, k); });
                            } else if (val && typeof val === 'object') {
                                if (val._id && String(val._id).indexOf('node//') === 0) {
                                    addNode(val, val.meshid || k);
                                } else {
                                    for (var subk in val) {
                                        var subval = val[subk];
                                        if (subval && typeof subval === 'object') {
                                            addNode(subval, k);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // 3. Fallback: Parse from MeshCentral devices tree DOM if nodes object not exposed
                if (resultNodes.length === 0) {
                    try {
                        var nodeElements = document.querySelectorAll('[id^="d_node//"], [id^="node//"], [onclick*="node//"]');
                        nodeElements.forEach(function (el) {
                            var id = el.id ? el.id.replace(/^d_/, '') : '';
                            if (!id && el.getAttribute('onclick')) {
                                var match = el.getAttribute('onclick').match(/node\/\/[a-zA-Z0-9_\$]+/);
                                if (match) id = match[0];
                            }
                            if (id && !nodeMap[id]) {
                                var name = el.innerText.trim().split('\n')[0] || id;
                                addNode({ _id: id, name: name, conn: 1 });
                            }
                        });
                    } catch (e) {}
                }

                return { nodes: resultNodes, meshes: resultMeshes };
            },

            loadNodes: function (cb) {
                var self = this;
                self.nodeLoadError = null;

                // Step 1: Immediately read from browser's live MeshCentral memory
                var local = self.getNodesFromBrowser();
                if (local.nodes && local.nodes.length > 0) {
                    self.nodes = local.nodes;
                    self.meshes = local.meshes;
                    if (cb) { cb(); cb = null; }
                }

                // Step 2: Query plugin backend API in background to merge any missing nodes
                fetch('/plugin/multideploy/api/nodes')
                    .then(function (r) {
                        if (!r.ok) throw new Error('Сервер вернул HTTP ' + r.status);
                        return r.json();
                    })
                    .then(function (data) {
                        if (data && data.nodes && data.nodes.length > 0) {
                            var map = {};
                            self.nodes.forEach(function (n) { map[n._id] = n; });

                            data.nodes.forEach(function (n) {
                                if (!map[n._id]) {
                                    self.nodes.push(n);
                                } else {
                                    map[n._id].online = n.online;
                                    if (n.ip && !map[n._id].ip) map[n._id].ip = n.ip;
                                    if (n.os && map[n._id].os === 'Unknown') map[n._id].os = n.os;
                                    if (Array.isArray(n.tags)) map[n._id].tags = n.tags.slice();
                                }
                            });

                            if (data.meshes && data.meshes.length > 0) {
                                var mMap = {};
                                self.meshes.forEach(function (m) { mMap[m._id] = true; });
                                data.meshes.forEach(function (m) {
                                    if (!mMap[m._id]) self.meshes.push(m);
                                });
                            }
                        }

                        self.populateTagFilter();
                        if (cb) cb();
                        self.filterNodes();
                    })
                    .catch(function (e) {
                        console.warn('[MultiDeploy] /api/nodes fetch:', e);
                        self.nodeLoadError = 'Не удалось загрузить список компьютеров: ' + e.message;
                        if (cb) cb();
                        self.filterNodes();
                    });
            },

            openModal: function () {
                var self = this;
                var existing = document.getElementById('multideploy-modal-overlay');
                if (existing) existing.remove();
                // MeshCentral redirects printable keys to its device filter unless
                // it believes a dialog is open. Mark this custom dialog as active.
                if (typeof xxdialogMode !== 'undefined') {
                    self.previousMeshDialogMode = xxdialogMode;
                    xxdialogMode = 99;
                }

                var overlay = document.createElement('div');
                overlay.id = 'multideploy-modal-overlay';
                overlay.className = 'md-modal-overlay';
                overlay.innerHTML = `
                    <div class="md-modal">
                        <div class="md-header">
                            <h2>📤 Отправка файлов на компьютеры (MultiDeploy <span style="font-size: 12px; color: #38bdf8; font-weight: 500; background: #1e293b; padding: 2px 8px; border-radius: 10px; border: 1px solid #334155;">v3.0.5</span>)</h2>
                            <button class="md-close" onclick="window.MultiDeployPlugin.closeModal()">✕</button>
                        </div>
                        <div class="md-tabs">
                            <div class="md-tab active" id="md-tab-ai" onclick="window.MultiDeployPlugin.switchTab('ai')">🤖 ИИ-Агент развёртывания</div>
                            <div class="md-tab" id="md-tab-new" onclick="window.MultiDeployPlugin.switchTab('new')">📁 Обычная отправка</div>
                            <div class="md-tab" id="md-tab-monitor" onclick="window.MultiDeployPlugin.switchTab('monitor')">📡 Отслеживание (<span id="md-active-counter">0</span>)</div>
                            <div class="md-tab" id="md-tab-history" onclick="window.MultiDeployPlugin.switchTab('history')">📜 История отправок</div>
                            <div class="md-tab" id="md-tab-settings" onclick="window.MultiDeployPlugin.switchTab('settings')">⚙️ Настройки ИИ</div>
                        </div>
                        <div class="md-content" id="md-content-body">
                            <div style="text-align: center; padding: 40px; color: #94a3b8;">
                                <div style="font-size: 24px; margin-bottom: 8px;">⏳</div>
                                <div>Загрузка списка компьютеров...</div>
                            </div>
                        </div>
                        <div class="md-footer" id="md-footer-controls"></div>
                    </div>
                `;
                document.body.appendChild(overlay);

                self.loadNodes(function () {
                    self.switchTab('ai');
                });
            },

            closeModal: function () {
                var overlay = document.getElementById('multideploy-modal-overlay');
                if (overlay) overlay.remove();
                if (typeof xxdialogMode !== 'undefined' && this.previousMeshDialogMode !== undefined) {
                    xxdialogMode = this.previousMeshDialogMode;
                    delete this.previousMeshDialogMode;
                }
                if (this.pollTimer) clearInterval(this.pollTimer);
            },

            switchTab: function (tab) {
                this.currentTab = tab;
                document.querySelectorAll('.md-tab').forEach(function (t) { t.classList.remove('active'); });
                var activeTabEl = document.getElementById('md-tab-' + tab);
                if (activeTabEl) activeTabEl.classList.add('active');

                if (tab === 'ai') this.renderAiTab();
                else if (tab === 'new') this.renderNewTab();
                else if (tab === 'monitor') this.renderMonitorTab();
                else if (tab === 'history') this.renderHistoryTab();
                else if (tab === 'settings') this.renderSettingsTab();
            },

            renderAiTab: function () {
                var self = this;
                var body = document.getElementById('md-content-body');
                var footer = document.getElementById('md-footer-controls');

                var meshOptions = '<option value="all">-- Все группы (Все компьютеры) --</option>';
                self.meshes.forEach(function (m) {
                    meshOptions += '<option value="' + m._id + '">' + m.name + '</option>';
                });

                body.innerHTML = `
                    <div class="md-card" style="border-left: 4px solid #38bdf8;">
                        <div class="md-section-title" style="color: #38bdf8; display: flex; align-items: center; justify-content: space-between;">
                            <span>🎯 1. ВЫБОР ЦЕЛЕВЫХ АПТЕК / КОМПЬЮТЕРОВ</span>
                            <span style="font-size: 11px; font-weight: normal; color: #94a3b8;">Поддерживается табличный выбор и вставка списка</span>
                        </div>
                        <div style="margin-bottom: 12px; background: #0f172a; border: 1px dashed #38bdf8; border-radius: 8px; padding: 12px;">
                            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                                <label style="font-size: 12px; font-weight: 600; color: #38bdf8;">📋 Вставьте список аптек / компьютеров (по номерам, адресам, именам или IP):</label>
                                <span style="font-size: 11px; color: #64748b;">через «;» или построчно (или через «,»)</span>
                            </div>
                            <textarea id="md-ai-targets-text" class="md-input" style="width: 100%; height: 54px; resize: vertical; font-family: monospace; font-size: 12px; box-sizing: border-box;" placeholder="Например: Михайловск — ул. Ленина, 198; Ставрополь — ул. Серова, 486/1; мкр. Любимово, 2" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();"></textarea>
                            <div style="margin-top: 8px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
                                <div style="display: flex; align-items: center; gap: 6px;">
                                    <label for="md-ai-must-contain" style="font-size: 12px; color: #cbd5e1; white-space: nowrap;">Обязательно в названии:</label>
                                    <input type="text" id="md-ai-must-contain" class="md-input" placeholder="Например: ИБ" style="width: 130px; padding: 4px 8px; font-size: 12px;" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                                </div>
                                <label style="display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: #94a3b8; cursor: pointer;">
                                    <input type="checkbox" id="md-ai-apply-filters" style="width: 14px; height: 14px;">
                                    <span>Учитывать фильтр группы/тегов</span>
                                </label>
                                <button class="md-btn md-btn-secondary" style="font-size: 12px; padding: 5px 12px;" onclick="window.MultiDeployPlugin.selectNodesByPharmacyText()">
                                    🔍 Выделить указанные аптеки в списке
                                </button>
                                <span id="md-ai-match-status" style="font-size: 12px; color: #34d399;"></span>
                            </div>
                        </div>

                        <div class="md-filter-row" style="flex-wrap: wrap;">
                            <select id="md-mesh-filter" class="md-select" style="flex: 1; min-width: 150px;" onchange="window.MultiDeployPlugin.filterNodes()">
                                ${meshOptions}
                            </select>
                            <select id="md-tag-filter" class="md-select" style="flex: 1; min-width: 165px;" onchange="window.MultiDeployPlugin.filterNodes()">
                                ${self.buildTagFilterOptions()}
                            </select>
                            <input type="text" id="md-search-filter" class="md-input" placeholder="Поиск по имени, ОС, IP или тегу..." style="flex: 1.3; min-width: 180px;" oninput="window.MultiDeployPlugin.filterNodes()" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.selectAllOnline()">Только в сети</button>
                            <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.toggleSelectAll()">Все</button>
                            <button class="md-btn md-btn-secondary" title="Обновить список компьютеров" onclick="window.MultiDeployPlugin.loadNodes(function(){ window.MultiDeployPlugin.filterNodes(); })">🔄</button>
                        </div>
                        <div class="md-nodes-table-wrap">
                            <table class="md-table">
                                <thead>
                                    <tr>
                                        <th style="width: 30px;"><input type="checkbox" id="md-select-all-cb" onchange="window.MultiDeployPlugin.onMasterCheckbox(this.checked)"></th>
                                        <th>Компьютер</th>
                                        <th>ОС</th>
                                        <th>IP адрес</th>
                                        <th>Статус</th>
                                    </tr>
                                </thead>
                                <tbody id="md-nodes-tbody">
                                    <!-- Rendered by filterNodes() -->
                                </tbody>
                            </table>
                        </div>
                        <div style="margin-top: 8px; font-size: 12px; color: #94a3b8;" id="md-selected-count-msg">
                            Выбрано: 0 компьютеров
                        </div>
                    </div>

                    <div class="md-card" style="border-left: 4px solid #a855f7;">
                        <div class="md-section-title" style="color: #a855f7; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                            <span>📦 2. ВЫБОР ФАЙЛА И РЕЖИМА ЗАДАЧИ</span>
                            <div style="display: flex; gap: 6px;">
                                <button type="button" id="md-mode-btn-install" class="md-btn md-btn-ai" style="font-size: 12px; padding: 5px 12px;" onclick="window.MultiDeployPlugin.setAiMode('install')">📦 Установка ПО</button>
                                <button type="button" id="md-mode-btn-script" class="md-btn md-btn-secondary" style="font-size: 12px; padding: 5px 12px;" onclick="window.MultiDeployPlugin.setAiMode('script')">📜 Выполнение скрипта</button>
                            </div>
                        </div>
                        <div id="md-script-source-wrap" style="display: none; margin-bottom: 12px; gap: 6px; align-items: center; flex-wrap: wrap;">
                            <span style="font-size: 12px; color: #94a3b8; margin-right: 4px;">Источник скрипта:</span>
                            <button type="button" id="md-source-btn-file" class="md-btn md-btn-ai" style="font-size: 12px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.setScriptSource('file')">📂 Загрузить файл</button>
                            <button type="button" id="md-source-btn-editor" class="md-btn md-btn-secondary" style="font-size: 12px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.setScriptSource('editor')">✍️ Редактор кода / Библиотека</button>
                        </div>
                        <div class="md-dropzone" id="md-dropzone" onclick="document.getElementById('md-file-input').click()">
                            <input type="file" id="md-file-input" style="display: none;" onchange="window.MultiDeployPlugin.handleAiFileSelect(this.files)">
                            <div id="md-file-info">
                                <div style="font-size: 24px; margin-bottom: 6px;">📂</div>
                                <div style="font-weight: 500;">Нажмите или перетащите файл сюда</div>
                                <div style="font-size: 12px; color: #64748b; margin-top: 4px;">.msi, .exe, .ps1, .bat, .cmd, .sh, .zip и любые дистрибутивы</div>
                            </div>
                        </div>
                        <div id="md-ai-zip-wrap" style="display: none; margin-top: 10px; background: #0f172a; border: 1px solid #38bdf8; border-radius: 8px; padding: 10px 12px;">
                            <label style="font-size: 12px; font-weight: 600; color: #38bdf8; display: block; margin-bottom: 6px;">📦 Файл запуска внутри .zip архива (entryPoint):</label>
                            <select id="md-ai-zip-entrypoint" class="md-select" style="width: 100%;" onchange="window.MultiDeployPlugin.onZipEntryPointChange(this.value)">
                                <option value="">-- Выберите исполняемый файл --</option>
                            </select>
                            <div id="md-ai-zip-status" style="font-size: 11px; color: #94a3b8; margin-top: 4px;"></div>
                        </div>
                        <div id="md-inline-script-wrap" style="display: none; background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 12px;">
                            <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 10px;">
                                <select id="md-script-lib-select" class="md-select" style="flex: 1; min-width: 220px;" onchange="window.MultiDeployPlugin.onScriptTemplateSelect(this.value)">
                                    <option value="">-- Выберите шаблон из библиотеки или пишите новый --</option>
                                </select>
                                <button type="button" class="md-btn md-btn-secondary" style="font-size: 11px; padding: 5px 10px;" onclick="window.MultiDeployPlugin.saveCurrentInlineScript()">💾 Сохранить в библиотеку</button>
                                <button type="button" class="md-btn md-btn-secondary" style="font-size: 11px; padding: 5px 10px; color: #fca5a5;" onclick="window.MultiDeployPlugin.deleteSelectedLibraryScript()">🗑️ Удалить</button>
                            </div>
                            <div style="display: grid; grid-template-columns: 180px 1fr; gap: 10px; margin-bottom: 10px;">
                                <div>
                                    <label style="font-size: 11px; color: #94a3b8; display: block; margin-bottom: 3px;">Язык скрипта:</label>
                                    <select id="md-inline-lang" class="md-select" style="width: 100%;" onchange="window.MultiDeployPlugin.onInlineLangChange(this.value)">
                                        <option value="ps1" selected>PowerShell (.ps1)</option>
                                        <option value="cmd">Batch (.cmd)</option>
                                        <option value="sh">Bash (.sh)</option>
                                    </select>
                                </div>
                                <div>
                                    <label style="font-size: 11px; color: #94a3b8; display: block; margin-bottom: 3px;">Имя скрипта:</label>
                                    <input type="text" id="md-inline-name" class="md-input" style="width: 96%;" value="custom_script.ps1" placeholder="Например: audit_disk.ps1" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                                </div>
                            </div>
                            <div id="md-inline-chcp-wrap" style="display: none; margin-bottom: 8px; font-size: 12px; color: #cbd5e1;">
                                <label style="cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
                                    <input type="checkbox" id="md-inline-chcp" checked> Добавить пролог <code>@chcp 65001 &gt;nul</code> (UTF-8 для cmd.exe)
                                </label>
                            </div>
                            <textarea id="md-inline-code" class="md-input" rows="8" style="width: 98%; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.45; resize: vertical; background: #020617; color: #e2e8f0;" placeholder="Введите код скрипта..." onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();"></textarea>
                            <div style="font-size: 11px; color: #64748b; margin-top: 6px;">
                                💡 Переменные окружения узла: <code>$env:MD_NODE_NAME</code>, <code>$env:MD_NODE_IP</code> (Windows) | <code>$MD_NODE_NAME</code>, <code>$MD_NODE_IP</code> (Linux)
                            </div>
                        </div>
                    </div>

                    <div class="md-card" style="border-left: 4px solid #10b981;">
                        <div class="md-section-title" style="color: #10b981; display: flex; justify-content: space-between; align-items: center;">
                            <span id="md-ai-params-title">⚙️ 3. ПАРАМЕТРЫ ТИХОЙ УСТАНОВКИ</span>
                            <button class="md-btn md-btn-ai" id="md-ai-detect-btn" style="font-size: 11px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.suggestInstallParams(null, true)">
                                🤖 Подобрать ключи ИИ
                            </button>
                        </div>
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px;">
                            <div id="md-ai-preset-wrap">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Шаблон тихой установки:</label>
                                <select id="md-ai-preset" class="md-select" style="width: 100%;" onchange="window.MultiDeployPlugin.onAiPresetChange(this.value)">
                                    <option value="msi">MSI установщик (/qn /norestart)</option>
                                    <option value="inno">Inno Setup (/VERYSILENT /SUPPRESSMSGBOXES /NORESTART)</option>
                                    <option value="nsis">NSIS (/S)</option>
                                    <option value="installshield">InstallShield (/s /v&quot;/qn&quot;)</option>
                                    <option value="wix">WiX / Microsoft (/quiet /norestart)</option>
                                    <option value="7z">7-Zip SFX (-y)</option>
                                    <option value="ps1">PowerShell скрипт (.ps1)</option>
                                    <option value="cmd">Batch / CMD скрипт (.bat/.cmd)</option>
                                    <option value="custom">Пользовательские параметры...</option>
                                </select>
                            </div>
                            <div>
                                <label id="md-ai-args-label" style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Ключи тихой установки (аргументы):</label>
                                <input type="text" id="md-ai-run-args" class="md-input" style="width: 95%;" value="/qn /norestart" oninput="this.dataset.userEdited='1'" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Временная папка назначения на клиенте:</label>
                                <input type="text" id="md-ai-dest-path" class="md-input" style="width: 95%;" value="C:\\Temp" placeholder="C:\\Temp или /tmp" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Параллельных передач:</label>
                                <select id="md-ai-concurrency" class="md-select" style="width: 100%;">
                                    <option value="1">1 (последовательно)</option>
                                    <option value="2">2</option>
                                    <option value="3" selected>3 (рекомендуется)</option>
                                    <option value="5">5</option>
                                    <option value="10">10</option>
                                </select>
                            </div>
                            <div id="md-ai-expected-name-wrap">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Ожидаемое имя в реестре (опционально):</label>
                                <input type="text" id="md-ai-expected-name" class="md-input" style="width: 95%;" placeholder="Например: Dahua Zabbix Monitor" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div id="md-ai-expected-version-wrap">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Ожидаемая версия в реестре (опционально):</label>
                                <input type="text" id="md-ai-expected-version" class="md-input" style="width: 95%;" placeholder="Например: 8.3.25" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div id="md-ai-run-as-wrap" style="display: none;">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Контекст выполнения:</label>
                                <select id="md-ai-run-as-user" class="md-select" style="width: 100%;">
                                    <option value="0" selected>SYSTEM (от имени системы)</option>
                                    <option value="1">Активный пользователь (текущая сессия)</option>
                                </select>
                            </div>
                            <div id="md-ai-script-timeout-wrap" style="display: none;">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Таймаут скрипта (сек):</label>
                                <input type="number" id="md-ai-script-timeout" class="md-input" style="width: 95%;" value="120" min="5" max="3600" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div id="md-ai-expected-output-wrap" style="display: none;">
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Ожидаемый текст в выводе (опционально):</label>
                                <input type="text" id="md-ai-expected-output" class="md-input" style="width: 95%;" placeholder="Текст или /regex/ в stdout" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Ожидаемый файл на диске (опционально):</label>
                                <input type="text" id="md-ai-expected-file" class="md-input" style="width: 95%;" placeholder="Например: C:\\zabbix\\dahua\\dahua_monitor.exe" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                        </div>
                        <div id="md-ai-fail-stderr-wrap" style="display: none; margin-bottom: 10px;">
                            <label style="cursor: pointer; display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: #cbd5e1;">
                                <input type="checkbox" id="md-ai-fail-on-stderr" style="width: 15px; height: 15px;">
                                <span>Считать ошибкой непустой <code>stderr</code></span>
                            </label>
                        </div>
                        <div id="md-ai-detect-status" style="display: none; font-size: 12px; background: #0f172a; border: 1px solid #334155; border-radius: 6px; padding: 8px 12px; color: #cbd5e1;"></div>
                    </div>

                    <div class="md-card" style="border-left: 4px solid #f59e0b;">
                        <div class="md-section-title" style="color: #f59e0b;">🤖 4. АВТОНОМНОСТЬ ИИ, ТЕГИРОВАНИЕ И САМОИСЦЕЛЕНИЕ</div>
                        <div style="margin-bottom: 14px;">
                            <label style="font-size: 13px; font-weight: 600; color: #f1f5f9; display: block; margin-bottom: 4px;">🏷️ Тег MeshCentral при успешной установке:</label>
                            <input type="text" id="md-ai-tag" class="md-input" style="width: 100%; box-sizing: border-box;" placeholder="Например: 1С_8.3.25_ok или Аптека_Обновлена" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            <div style="font-size: 11px; color: #94a3b8; margin-top: 4px;">
                                💡 При подтверждении успешной установки ИИ-Агент автоматически запишет этот тег в базу данных MeshCentral для каждого компьютера.
                            </div>
                        </div>

                        <div style="display: flex; flex-direction: column; gap: 8px;">
                            <div style="display: flex; align-items: center; justify-content: space-between; background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155;">
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 13px;">
                                    <input type="checkbox" id="md-ai-self-heal" checked style="width: 16px; height: 16px;">
                                    <span><strong>Автономное самоисправление при сбоях</strong> (устранение зависших процессов msiexec/setup, снятие блокировок)</span>
                                </label>
                                <div style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: #94a3b8;">
                                    <span>Кол-во повторов:</span>
                                    <select id="md-ai-max-retries" class="md-select" style="padding: 3px 8px; font-size: 12px;">
                                        <option value="1">1</option>
                                        <option value="2" selected>2</option>
                                        <option value="3">3</option>
                                    </select>
                                </div>
                            </div>

                            <div style="background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155;">
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 13px;">
                                    <input type="checkbox" id="md-ai-autoclean" checked style="width: 16px; height: 16px;">
                                    <span><strong>Автоматическая очистка</strong> (удалять установочный файл с удаленного ПК после подтверждения успеха)</span>
                                </label>
                            </div>

                            <div id="md-ai-upgrade-mode-wrap" style="background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155;">
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 13px;">
                                    <input type="checkbox" id="md-ai-upgrade-mode" style="width: 16px; height: 16px;">
                                    <span><strong>Режим обновления поверх старой версии</strong> (при конфликте версий / коде 1638 — удалять старую версию или принудительно переустанавливать)</span>
                                </label>
                            </div>

                            <div id="md-ai-preflight-wrap" style="background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155;">
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 8px;">
                                    <input type="checkbox" id="md-ai-preflight" style="width: 16px; height: 16px;">
                                    <span><strong>⚡ Pre-flight проверка перед закачкой</strong> (уже установлено / свободное место / блокирующие процессы)</span>
                                </label>
                                <div style="display: grid; grid-template-columns: 1fr 220px; gap: 8px; padding-left: 24px;">
                                    <input type="text" id="md-ai-blocking-processes" class="md-input" style="font-size: 12px;" placeholder="Блокирующие процессы, напр.: 1cv8.exe, 1cv8c.exe" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                                    <select id="md-ai-blocking-mode" class="md-select" style="font-size: 12px;">
                                        <option value="skip" selected>Не мешать работе — пропустить ПК</option>
                                        <option value="kill">Закрыть перед установкой</option>
                                    </select>
                                </div>
                            </div>

                            <div id="md-ai-canary-wrap" style="background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155; display: flex; align-items: center; justify-content: space-between;">
                                <label style="cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 13px;">
                                    <input type="checkbox" id="md-ai-canary-enabled" style="width: 16px; height: 16px;">
                                    <span><strong>🐤 Тестовая волна (Canary)</strong> — сначала проверить на первых N ПК, при 100% сбое поставить на паузу</span>
                                </label>
                                <div style="display: flex; align-items: center; gap: 6px; font-size: 12px; color: #94a3b8;">
                                    <span>Первых ПК:</span>
                                    <select id="md-ai-canary-count" class="md-select" style="padding: 3px 8px; font-size: 12px;">
                                        <option value="1">1</option>
                                        <option value="2" selected>2</option>
                                        <option value="3">3</option>
                                    </select>
                                </div>
                            </div>

                            <div id="md-offline-queue-wrap" style="background: #0f172a; padding: 10px 14px; border-radius: 6px; border: 1px solid #334155; display: flex; align-items: center; justify-content: space-between;">
                                <div style="font-size: 13px;">
                                    <strong>⏳ Доставить оффлайн-ПК при появлении в сети</strong>
                                    <span style="color: #94a3b8; font-size: 12px; display: block;">Сервер сохранит задачу и автоматически доставит её при подключении агента</span>
                                </div>
                                <select id="md-wait-offline-hours" class="md-select" style="padding: 4px 10px; font-size: 12px;">
                                    <option value="0" selected>Не ждать</option>
                                    <option value="24">Ждать 24 часа</option>
                                    <option value="72">Ждать 72 часа</option>
                                    <option value="168">Ждать 7 дней</option>
                                </select>
                            </div>
                        </div>
                    </div>
                `;

                footer.innerHTML = `
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.closeModal()">Отмена</button>
                    <button class="md-btn md-btn-ai" id="md-ai-start-btn" style="font-size: 14px; padding: 9px 20px;" onclick="window.MultiDeployPlugin.startAiDeployment()">
                        🤖 Запустить ИИ-Агента развёртывания
                    </button>
                `;

                self.setupDragAndDrop();
                self.filterNodes();
            },

            parsePharmacyTokens: function (raw) {
                var clean = String(raw || '').trim();
                if (!clean) return [];
                var sep = /[\r\n;]+/.test(clean) ? /[\r\n;]+/ : /[,]+/;
                return clean.split(sep).map(function (t) { return t.trim(); }).filter(function (t) { return t.length > 0; });
            },

            matchNodeToPharmacyToken: function (n, token) {
                function norm(s) {
                    return String(s || '').toLowerCase().replace(/ё/g, 'е');
                }
                var nName = norm(n.name);
                var nIp = norm(n.ip);
                var nId = norm(n._id);
                var tLow = norm(token);

                if (nName.indexOf(tLow) !== -1 || nIp.indexOf(tLow) !== -1 || nId.indexOf(tLow) !== -1) return true;
                if (/^\d+$/.test(tLow)) {
                    var numReg = new RegExp('(^|[^0-9])' + tLow + '([^0-9]|$)', 'i');
                    return numReg.test(nName);
                }

                var stopWords = {
                    'г': 1, 'ул': 1, 'д': 1, 'с': 1, 'п': 1, 'ст': 1, 'пос': 1,
                    'пер': 1, 'пр': 1, 'мкр': 1, 'к': 1, 'корп': 1, 'стр': 1,
                    'пом': 1, 'лит': 1, 'дом': 1, 'улица': 1, 'город': 1, 'село': 1
                };
                var parts = tLow.split(/[\s,;.\-—–()]+/).filter(function (p) {
                    if (!p) return false;
                    if (stopWords[p]) return false;
                    if (/^\d+$/.test(p)) return true;
                    return p.length >= 2;
                });
                if (parts.length === 0) return false;

                return parts.every(function (part) {
                    if (/^\d+$/.test(part)) {
                        var reg = new RegExp('(^|[^0-9])' + part + '([^0-9]|$)', 'i');
                        return reg.test(nName);
                    }
                    return nName.indexOf(part) !== -1;
                });
            },

            selectNodesByPharmacyText: function () {
                var self = this;
                var textEl = document.getElementById('md-ai-targets-text');
                var mustEl = document.getElementById('md-ai-must-contain');
                var applyFiltersEl = document.getElementById('md-ai-apply-filters');
                var statusEl = document.getElementById('md-ai-match-status');
                if (!textEl) return;

                var raw = textEl.value.trim();
                var mustContain = mustEl ? mustEl.value.trim().toLowerCase().replace(/ё/g, 'е') : '';
                var applyFilters = !!(applyFiltersEl && applyFiltersEl.checked);
                var activeFilters = applyFilters ? self.getActiveNodeFilters() : null;

                if (!raw && !mustContain) {
                    if (statusEl) statusEl.innerText = 'Введите номера/названия аптек или фильтр названия';
                    return;
                }

                var tokens = raw ? self.parsePharmacyTokens(raw) : [];
                var matchedCount = 0;
                var onlineCount = 0;
                self.selectedNodes = {};

                self.nodes.forEach(function (n) {
                    if (activeFilters && !self.nodeMatchesFilters(n, activeFilters.meshFilter, activeFilters.tagFilter, activeFilters.searchFilter)) {
                        return;
                    }
                    var nNameNorm = String(n.name || '').toLowerCase().replace(/ё/g, 'е');
                    if (mustContain && nNameNorm.indexOf(mustContain) === -1) {
                        return;
                    }
                    var isMatched = (tokens.length === 0) ? true : tokens.some(function (token) {
                        return self.matchNodeToPharmacyToken(n, token);
                    });

                    if (isMatched) {
                        self.selectedNodes[n._id] = true;
                        matchedCount++;
                        if (n.online) onlineCount++;
                    }
                });

                self.filterNodes();
                if (statusEl) {
                    statusEl.innerText = '✅ Найдено и выделено: ' + matchedCount + ' компьютеров (' + onlineCount + ' в сети)';
                }
            },

            setAiMode: function (mode) {
                var m = (mode === 'script') ? 'script' : 'install';
                this.aiMode = m;
                var btnInst = document.getElementById('md-mode-btn-install');
                var btnScr = document.getElementById('md-mode-btn-script');
                if (btnInst) btnInst.className = (m === 'install') ? 'md-btn md-btn-ai' : 'md-btn md-btn-secondary';
                if (btnScr) btnScr.className = (m === 'script') ? 'md-btn md-btn-ai' : 'md-btn md-btn-secondary';

                var isScript = (m === 'script');
                var showHide = function (id, show) {
                    var el = document.getElementById(id);
                    if (el) el.style.display = show ? '' : 'none';
                };
                showHide('md-ai-preset-wrap', !isScript);
                showHide('md-ai-detect-btn', !isScript);
                showHide('md-ai-expected-name-wrap', !isScript);
                showHide('md-ai-expected-version-wrap', !isScript);
                showHide('md-ai-upgrade-mode-wrap', !isScript);
                showHide('md-ai-run-as-wrap', isScript);
                showHide('md-ai-script-timeout-wrap', isScript);
                showHide('md-ai-expected-output-wrap', isScript);
                showHide('md-ai-fail-stderr-wrap', isScript);
                var srcWrap = document.getElementById('md-script-source-wrap');
                if (srcWrap) srcWrap.style.display = isScript ? 'flex' : 'none';
                var zipWrap = document.getElementById('md-ai-zip-wrap');
                if (zipWrap && isScript) zipWrap.style.display = 'none';
                if (isScript) {
                    this.setScriptSource(this.scriptSource || 'file');
                } else {
                    showHide('md-dropzone', true);
                    showHide('md-inline-script-wrap', false);
                }

                var titleEl = document.getElementById('md-ai-params-title');
                if (titleEl) titleEl.innerText = isScript ? '⚙️ 3. ПАРАМЕТРЫ ВЫПОЛНЕНИЯ СКРИПТА' : '⚙️ 3. ПАРАМЕТРЫ ТИХОЙ УСТАНОВКИ';
                var argsLbl = document.getElementById('md-ai-args-label');
                if (argsLbl) argsLbl.innerText = isScript ? 'Аргументы скрипта (опционально):' : 'Ключи тихой установки (аргументы):';
                var argsEl = document.getElementById('md-ai-run-args');
                if (argsEl) {
                    var installerDefaults = ['/qn /norestart', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '/S', '/s /v"/qn"', '/quiet /norestart', '-y'];
                    if (isScript) {
                        argsEl.placeholder = 'Например: -Target C:\\App -Force';
                        if (argsEl.dataset.userEdited !== '1' || installerDefaults.indexOf(argsEl.value.trim()) !== -1) {
                            argsEl.value = '';
                            delete argsEl.dataset.userEdited;
                        }
                    } else {
                        argsEl.placeholder = '';
                        if (argsEl.dataset.userEdited !== '1' && !argsEl.value.trim()) {
                            var presetEl = document.getElementById('md-ai-preset');
                            if (presetEl) this.onAiPresetChange(presetEl.value);
                        }
                    }
                }
                var startBtn = document.getElementById('md-ai-start-btn');
                if (startBtn) startBtn.innerText = isScript ? '📜 Запустить скрипт на компьютерах' : '🤖 Запустить ИИ-Агента развёртывания';
            },

            setScriptSource: function (source) {
                var s = (source === 'editor') ? 'editor' : 'file';
                this.scriptSource = s;
                var btnFile = document.getElementById('md-source-btn-file');
                var btnEd = document.getElementById('md-source-btn-editor');
                if (btnFile) btnFile.className = (s === 'file') ? 'md-btn md-btn-ai' : 'md-btn md-btn-secondary';
                if (btnEd) btnEd.className = (s === 'editor') ? 'md-btn md-btn-ai' : 'md-btn md-btn-secondary';
                var dz = document.getElementById('md-dropzone');
                var ed = document.getElementById('md-inline-script-wrap');
                if (dz) dz.style.display = (s === 'file') ? '' : 'none';
                if (ed) ed.style.display = (s === 'editor') ? '' : 'none';
                if (s === 'editor' && (!this.scriptLibrary || !this.scriptLibrary.length)) {
                    this.loadScriptLibrary();
                }
            },

            onInlineLangChange: function (lang) {
                var l = (lang === 'cmd' || lang === 'sh') ? lang : 'ps1';
                var nameEl = document.getElementById('md-inline-name');
                if (nameEl) {
                    var cur = (nameEl.value || '').trim() || 'custom_script';
                    cur = cur.replace(/\.(ps1|bat|cmd|sh)$/i, '');
                    nameEl.value = cur + '.' + l;
                }
                var chcpWrap = document.getElementById('md-inline-chcp-wrap');
                if (chcpWrap) chcpWrap.style.display = (l === 'cmd') ? '' : 'none';
            },

            loadScriptLibrary: function () {
                var self = this;
                return self.sendServerAction({ pluginaction: 'listScripts' }).then(function (res) {
                    if (res && res.ok && Array.isArray(res.scripts)) {
                        self.scriptLibrary = res.scripts;
                        self.renderScriptLibrarySelect();
                    }
                    return res;
                }).catch(function () {});
            },

            renderScriptLibrarySelect: function (selectedId) {
                var sel = document.getElementById('md-script-lib-select');
                if (!sel) return;
                var list = this.scriptLibrary || [];
                var html = '<option value="">-- Выберите шаблон из библиотеки или пишите новый --</option>';
                list.forEach(function (s) {
                    var prefix = s.builtin ? '📌 ' : '⭐ ';
                    html += '<option value="' + String(s.id).replace(/"/g, '&quot;') + '">' + prefix + String(s.name || s.fileName || s.id).replace(/</g, '&lt;') + ' (.' + (s.lang || 'ps1') + ')</option>';
                });
                sel.innerHTML = html;
                if (selectedId) sel.value = selectedId;
            },

            onScriptTemplateSelect: function (id) {
                if (!id) return;
                var list = this.scriptLibrary || [];
                var found = list.find(function (s) { return s.id === id; });
                if (!found) return;
                var langEl = document.getElementById('md-inline-lang');
                var nameEl = document.getElementById('md-inline-name');
                var codeEl = document.getElementById('md-inline-code');
                if (langEl) langEl.value = found.lang || 'ps1';
                this.onInlineLangChange(found.lang || 'ps1');
                if (nameEl) nameEl.value = found.fileName || ('script.' + (found.lang || 'ps1'));
                if (codeEl) codeEl.value = found.code || '';
            },

            saveCurrentInlineScript: function () {
                var self = this;
                var langEl = document.getElementById('md-inline-lang');
                var nameEl = document.getElementById('md-inline-name');
                var codeEl = document.getElementById('md-inline-code');
                var selEl = document.getElementById('md-script-lib-select');
                var lang = langEl ? langEl.value : 'ps1';
                var fileName = nameEl ? nameEl.value.trim() : '';
                var code = codeEl ? codeEl.value : '';
                if (!code.trim()) { alert('Введите код скрипта перед сохранением.'); return Promise.resolve(); }
                var existingId = selEl ? selEl.value : '';
                var existing = (self.scriptLibrary || []).find(function (s) { return s.id === existingId; });
                var defaultTitle = (existing && !existing.builtin) ? existing.name : (fileName.replace(/\.(ps1|bat|cmd|sh)$/i, '') || 'Мой скрипт');
                var title = (typeof prompt === 'function') ? prompt('Название шаблона в библиотеке:', defaultTitle) : defaultTitle;
                if (!title) return Promise.resolve();
                return self.sendServerAction({
                    pluginaction: 'saveScript',
                    script: {
                        id: (existing && !existing.builtin) ? existing.id : '',
                        name: title.trim(),
                        fileName: fileName || ('script.' + lang),
                        lang: lang,
                        code: code
                    }
                }).then(function (res) {
                    if (res && res.ok) {
                        self.scriptLibrary = res.scripts || self.scriptLibrary;
                        self.renderScriptLibrarySelect(res.script && res.script.id);
                    } else if (res && res.error) {
                        alert('Ошибка сохранения: ' + res.error);
                    }
                    return res;
                });
            },

            deleteSelectedLibraryScript: function () {
                var self = this;
                var selEl = document.getElementById('md-script-lib-select');
                var id = selEl ? selEl.value : '';
                if (!id) { alert('Выберите шаблон из списка для удаления.'); return Promise.resolve(); }
                return self.sendServerAction({ pluginaction: 'deleteScript', id: id }).then(function (res) {
                    if (res && res.ok) {
                        self.scriptLibrary = res.scripts || [];
                        self.renderScriptLibrarySelect('');
                    } else if (res && res.error) {
                        alert('Ошибка удаления: ' + res.error);
                    }
                    return res;
                });
            },

            encodeUtf8Base64: function (str) {
                var s = String(str || '');
                if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
                var bytes;
                if (typeof TextEncoder !== 'undefined') {
                    bytes = new TextEncoder().encode(s);
                } else {
                    var u = unescape(encodeURIComponent(s));
                    bytes = new Uint8Array(u.length);
                    for (var i = 0; i < u.length; i++) bytes[i] = u.charCodeAt(i);
                }
                var bin = '';
                for (var j = 0; j < bytes.length; j++) bin += String.fromCharCode(bytes[j]);
                return btoa(bin);
            },

            buildInlineScriptFileData: function (opts) {
                var o = opts || {};
                var lang = String(o.lang || 'ps1').toLowerCase();
                if (lang !== 'ps1' && lang !== 'cmd' && lang !== 'sh') lang = 'ps1';
                var rawName = String(o.name || ('script.' + lang)).trim().replace(/[\\/:*?"<>|]/g, '_');
                if (!rawName) rawName = 'script.' + lang;
                if (!/\.(ps1|bat|cmd|sh)$/i.test(rawName)) rawName += '.' + lang;

                var text = String(o.code || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                if (lang === 'cmd' && o.addChcp !== false && !/^\s*@?chcp\s+65001\b/im.test(text)) {
                    text = '@chcp 65001 >nul\n' + text;
                }
                if (lang === 'ps1' || lang === 'cmd') {
                    text = text.replace(/\n/g, '\r\n');
                }

                var encodedBytes;
                if (typeof Buffer !== 'undefined') {
                    encodedBytes = new Uint8Array(Buffer.from(text, 'utf8'));
                } else if (typeof TextEncoder !== 'undefined') {
                    encodedBytes = new TextEncoder().encode(text);
                } else {
                    var u = unescape(encodeURIComponent(text));
                    encodedBytes = new Uint8Array(u.length);
                    for (var i = 0; i < u.length; i++) encodedBytes[i] = u.charCodeAt(i);
                }

                var finalBytes;
                if (lang === 'ps1') {
                    finalBytes = new Uint8Array(3 + encodedBytes.length);
                    finalBytes[0] = 0xEF;
                    finalBytes[1] = 0xBB;
                    finalBytes[2] = 0xBF;
                    finalBytes.set(encodedBytes, 3);
                } else {
                    finalBytes = encodedBytes;
                }

                return {
                    fileName: rawName,
                    lang: lang,
                    bytes: finalBytes,
                    size: finalBytes.length,
                    createFileObject: function () {
                        if (typeof File === 'function') {
                            return new File([finalBytes], rawName, { type: 'text/plain;charset=utf-8' });
                        }
                        if (typeof Blob === 'function') {
                            var blob = new Blob([finalBytes], { type: 'text/plain;charset=utf-8' });
                            blob.name = rawName;
                            return blob;
                        }
                        return { name: rawName, size: finalBytes.length, bytes: finalBytes };
                    }
                };
            },

            onAiPresetChange: function (val) {
                var argsEl = document.getElementById('md-ai-run-args');
                if (!argsEl) return;
                delete argsEl.dataset.userEdited;
                if (val === 'msi') argsEl.value = '/qn /norestart';
                else if (val === 'inno') argsEl.value = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART';
                else if (val === 'nsis') argsEl.value = '/S';
                else if (val === 'installshield') argsEl.value = '/s /v"/qn"';
                else if (val === 'wix') argsEl.value = '/quiet /norestart';
                else if (val === '7z') argsEl.value = '-y';
                else if (val === 'ps1') argsEl.value = '';
                else if (val === 'cmd') argsEl.value = '';
                else if (val === 'custom') argsEl.value = '';
            },

            inspectLocalInstallerSignature: function (file) {
                return new Promise(function (resolve) {
                    var lower = (file.name || '').toLowerCase();
                    if (lower.endsWith('.msi')) return resolve({ preset: 'msi', args: '/qn /norestart', hint: 'Windows Installer (.msi)', mode: 'install' });
                    if (lower.endsWith('.ps1')) return resolve({ preset: 'ps1', args: '', hint: 'PowerShell скрипт (.ps1)', mode: 'script' });
                    if (lower.endsWith('.bat') || lower.endsWith('.cmd')) return resolve({ preset: 'cmd', args: '', hint: 'Пакетный файл (.bat/.cmd)', mode: 'script' });
                    if (lower.endsWith('.sh')) return resolve({ preset: 'custom', args: '', hint: 'Shell скрипт (.sh)', mode: 'script' });

                    if (!file.slice || typeof FileReader === 'undefined') return resolve(null);

                    function readSliceText(blob) {
                        return new Promise(function (resSlice) {
                            var reader = new FileReader();
                            reader.onerror = function () { resSlice(''); };
                            reader.onload = function () {
                                try {
                                    var bytes = new Uint8Array(reader.result);
                                    var text = '';
                                    for (var i = 0; i < bytes.length; i++) {
                                        var b = bytes[i];
                                        if (b >= 32 && b <= 126) text += String.fromCharCode(b);
                                        else if (b === 0) continue;
                                        else text += ' ';
                                    }
                                    resSlice(text);
                                } catch (e) { resSlice(''); }
                            };
                            reader.readAsArrayBuffer(blob);
                        });
                    }

                    var headSlice = file.slice(0, Math.min(file.size, 262144));
                    var tailPromise = (file.size > 262144) ? readSliceText(file.slice(Math.max(262144, file.size - 262144), file.size)) : Promise.resolve('');

                    Promise.all([readSliceText(headSlice), tailPromise]).then(function (parts) {
                        var text = (parts[0] || '') + ' ' + (parts[1] || '');
                        if (/Inno\s*Setup/i.test(text) || /InnoSetupVersion/i.test(text)) {
                            return resolve({ preset: 'inno', args: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', hint: 'Inno Setup' });
                        }
                        if (/Nullsoft/i.test(text) || /NSIS\s*Error/i.test(text)) {
                            return resolve({ preset: 'nsis', args: '/S', hint: 'NSIS (Nullsoft)' });
                        }
                        if (/InstallShield/i.test(text)) {
                            return resolve({ preset: 'installshield', args: '/s /v"/qn"', hint: 'InstallShield' });
                        }
                        if (/WiX\s*Toolset/i.test(text) || /\.wixburn/i.test(text)) {
                            return resolve({ preset: 'wix', args: '/quiet /norestart', hint: 'WiX Burn' });
                        }
                        if (/7zS\.sfx/i.test(text) || /7-Zip\s*SFX/i.test(text)) {
                            return resolve({ preset: '7z', args: '-y', hint: '7-Zip SFX' });
                        }
                        if (/WinRAR\s*SFX/i.test(text) || /Rar!/.test(text)) {
                            return resolve({ preset: 'custom', args: '/s', hint: 'WinRAR SFX' });
                        }
                        if (/Advanced\s*Installer/i.test(text)) {
                            return resolve({ preset: 'custom', args: '/exenoui /qn', hint: 'Advanced Installer' });
                        }
                        if (/Squirrel/i.test(text)) {
                            return resolve({ preset: 'custom', args: '--silent', hint: 'Squirrel Setup' });
                        }
                        resolve(null);
                    }).catch(function () { resolve(null); });
                });
            },

            suggestInstallParams: function (fileOverride, forceOverwrite) {
                var self = this;
                var file = fileOverride || (self.uploadedFile && self.uploadedFile.file);
                var statusEl = document.getElementById('md-ai-detect-status');
                var detectBtn = document.getElementById('md-ai-detect-btn');
                var presetEl = document.getElementById('md-ai-preset');
                var argsEl = document.getElementById('md-ai-run-args');
                var userEdited = argsEl && argsEl.dataset.userEdited === '1';

                if (!file) {
                    if (statusEl) {
                        statusEl.style.display = 'block';
                        statusEl.innerHTML = '⚠️ Сначала выберите установочный файл в блоке 2.';
                    }
                    return;
                }

                if (detectBtn) { detectBtn.disabled = true; detectBtn.innerText = '⏳ Поиск и анализ...'; }
                if (statusEl) {
                    statusEl.style.display = 'block';
                    statusEl.innerHTML = '🌐 Анализ сигнатур <strong>' + self.escapeHtml(file.name) + '</strong> и поиск тихих ключей в интернете...';
                }

                var webPromise = self.sendServerAction('webSearchSilentArgs', { query: file.name }).catch(function () { return { ok: false, results: [] }; });
                Promise.all([self.inspectLocalInstallerSignature(file), webPromise]).then(function (pair) {
                    var sig = pair[0];
                    var webRes = pair[1];
                    self.detectedFileSignature = sig;

                    if (sig && presetEl && argsEl && (forceOverwrite || !userEdited)) {
                        var hasSigOpt = Array.prototype.some.call(presetEl.options, function (o) { return o.value === sig.preset; });
                        presetEl.value = hasSigOpt ? sig.preset : 'custom';
                        argsEl.value = sig.args;
                    }

                    var webResults = (webRes && webRes.ok && Array.isArray(webRes.results)) ? webRes.results : [];
                    var payload = {
                        messages: [
                            {
                                role: 'system',
                                content: 'Ты — инженер по массовому развёртыванию ПО. Тебе даны имя файла, размер, локальная сигнатура движка (если найдена) и реальные результаты поиска в интернете (SilentInstallHQ и Winget). Определи точные ключи ТИХОЙ установки без окон. Если найдена сигнатура движка или точные флаги из интернета — опирайся в первую очередь на них. Отвечай строго в формате JSON без markdown: {"preset":"msi|inno|nsis|installshield|wix|7z|ps1|cmd|custom","args":"ключи запуска","programName":"название ПО","confidence":0-100,"reason":"краткое пояснение на русском","suggestedTag":"краткий_тег_без_пробелов"}'
                            },
                            {
                                role: 'user',
                                content: JSON.stringify({
                                    fileName: file.name,
                                    fileSizeBytes: file.size,
                                    detectedSignature: sig ? (sig.hint + ' (' + sig.args + ')') : 'не определена',
                                    webSearchResults: webResults
                                })
                            }
                        ],
                        temperature: 0.1,
                        max_tokens: 450
                    };

                    return self.sendServerAction('aiChat', payload).then(function (res) {
                        if (detectBtn) { detectBtn.disabled = false; detectBtn.innerText = '🤖 Подобрать ключи ИИ'; }
                        if (res && res.ok && res.data && res.data.choices && res.data.choices[0]) {
                            var raw = res.data.choices[0].message.content.trim();
                            raw = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
                            var suggestion = JSON.parse(raw);
                            var suggestedArgs = (typeof suggestion.args === 'string') ? suggestion.args.trim() : '';

                            var shouldApply = suggestedArgs.length > 0 && (forceOverwrite || !userEdited);
                            if (shouldApply) {
                                if (presetEl && suggestion.preset) {
                                    var hasOpt = Array.prototype.some.call(presetEl.options, function (o) { return o.value === suggestion.preset; });
                                    presetEl.value = hasOpt ? suggestion.preset : 'custom';
                                }
                                if (argsEl) {
                                    argsEl.value = suggestedArgs;
                                }
                            }

                            if (statusEl) {
                                var webBadge = webResults.length > 0 ? (' 🌐 (найдено источников: ' + webResults.length + ')') : '';
                                var applyBtn = '';
                                if (!shouldApply && suggestedArgs.length > 0) {
                                    var safeArgsAttr = suggestedArgs.replace(/'/g, "\\'");
                                    applyBtn = ' <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 2px 8px; margin-left: 6px;" onclick="document.getElementById(\'md-ai-run-args\').value=\'' + safeArgsAttr + '\'">✏️ Применить: ' + self.escapeHtml(suggestedArgs) + '</button>';
                                }
                                var tagBtn = '';
                                if (suggestion.suggestedTag) {
                                    var safeTag = String(suggestion.suggestedTag).replace(/'/g, '');
                                    tagBtn = ' <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 2px 8px; margin-left: 6px;" onclick="document.getElementById(\'md-ai-tag\').value=\'' + safeTag + '\'">🏷️ Тег: ' + self.escapeHtml(safeTag) + '</button>';
                                }
                                var argsLabel = suggestedArgs ? ('<code>' + self.escapeHtml(suggestedArgs) + '</code>') : '<em>не определены (оставлены ваши ключи)</em>';
                                statusEl.innerHTML = '🤖 <strong>ИИ-подбор' + webBadge + ' (' + self.escapeHtml(suggestion.programName || file.name) + '):</strong> ' + argsLabel + ' — ' + self.escapeHtml(suggestion.reason || '') + ' (' + (suggestion.confidence || 90) + '%).' + applyBtn + tagBtn;
                            }
                        } else if (statusEl) {
                            if (sig) {
                                statusEl.innerHTML = '🔍 Автоопределено по файлу: <strong>' + sig.hint + '</strong> (<code>' + sig.args + '</code>).';
                            } else {
                                statusEl.innerHTML = '⚠️ Не удалось получить ответ от ИИ (' + ((res && res.error) || 'проверьте ключ во вкладке Настройки ИИ') + '). Используются ваши текущие ключи.';
                            }
                        }
                    });
                }).catch(function () {
                    if (detectBtn) { detectBtn.disabled = false; detectBtn.innerText = '🤖 Подобрать ключи ИИ'; }
                });
            },

            validateZipEntryPoint: function (entryPoint) {
                if (typeof entryPoint !== 'string') {
                    return { ok: false, error: 'Не указан файл запуска внутри .zip (entryPoint)' };
                }
                var raw = entryPoint.trim();
                if (!raw) {
                    return { ok: false, error: 'Не указан файл запуска внутри .zip (entryPoint)' };
                }
                if (/[\0\r\n]/.test(raw)) {
                    return { ok: false, error: 'Недопустимые управляющие символы в entryPoint' };
                }
                if (/^[\\/]/.test(raw) || /^[a-zA-Z]:/.test(raw)) {
                    return { ok: false, error: 'Абсолютные пути в entryPoint запрещены (Path Traversal)' };
                }
                var normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
                var segments = normalized.split('/');
                for (var i = 0; i < segments.length; i++) {
                    var seg = segments[i];
                    if (!seg || seg === '.' || seg === '..') {
                        return { ok: false, error: 'Небезопасный путь entryPoint (обнаружен Path Traversal "..")' };
                    }
                }
                if (/[;&|`$<>'"]/.test(normalized)) {
                    return { ok: false, error: 'Недопустимые спецсимволы в entryPoint' };
                }
                if (!/\.(exe|msi|ps1|bat|cmd)$/i.test(normalized)) {
                    return { ok: false, error: 'entryPoint должен быть исполняемым файлом (.exe, .msi, .ps1, .bat, .cmd)' };
                }
                return { ok: true, path: normalized, winPath: normalized.replace(/\//g, '\\') };
            },

            decodeUtf8Bytes: function (uint8) {
                if (typeof TextDecoder !== 'undefined') {
                    return new TextDecoder('utf-8', { fatal: false }).decode(uint8);
                }
                var s = '';
                for (var i = 0; i < uint8.length; i++) s += String.fromCharCode(uint8[i]);
                try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
            },

            parseZipCentralDirectory: function (cdBytes, expectedCount) {
                var view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
                var entries = [];
                var executables = [];
                var off = 0;
                var count = 0;
                while (off + 46 <= cdBytes.length && (!expectedCount || count < expectedCount)) {
                    if (view.getUint32(off, true) !== 0x02014b50) break;
                    var compressedSize = view.getUint32(off + 20, true);
                    var size = view.getUint32(off + 24, true);
                    var nameLen = view.getUint16(off + 28, true);
                    var extraLen = view.getUint16(off + 30, true);
                    var commentLen = view.getUint16(off + 32, true);
                    if (off + 46 + nameLen > cdBytes.length) break;
                    var rawName = this.decodeUtf8Bytes(cdBytes.subarray(off + 46, off + 46 + nameLen));
                    off += 46 + nameLen + extraLen + commentLen;
                    count++;
                    if (!rawName || rawName.endsWith('/') || rawName.endsWith('\\')) continue;
                    var cleanName = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
                    if (cleanName.indexOf('..') !== -1 || /^[a-zA-Z]:/.test(cleanName) || /[\0\r\n]/.test(cleanName)) continue;
                    var isExec = /\.(exe|msi|ps1|bat|cmd)$/i.test(cleanName);
                    entries.push({ name: cleanName, size: size, compressedSize: compressedSize, isExecutable: isExec });
                    if (isExec) executables.push(cleanName);
                }
                return { ok: true, entries: entries, executables: executables };
            },

            parseZipEntries: function (input) {
                var bytes;
                if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
                else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
                else return { ok: false, entries: [], executables: [], error: 'Некорректный буфер ZIP' };

                if (bytes.length < 22) {
                    return { ok: false, entries: [], executables: [], error: 'Файл слишком мал для ZIP-архива' };
                }
                var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                var minOff = Math.max(0, bytes.length - 65557);
                var eocdOff = -1;
                for (var i = bytes.length - 22; i >= minOff; i--) {
                    if (view.getUint32(i, true) === 0x06054b50) {
                        var cLen = view.getUint16(i + 20, true);
                        if (i + 22 + cLen === bytes.length) {
                            eocdOff = i;
                            break;
                        }
                        if (eocdOff === -1) eocdOff = i;
                    }
                }
                if (eocdOff === -1) {
                    return { ok: false, entries: [], executables: [], error: 'Не найден заголовок End of Central Directory (.zip)' };
                }
                var totalEntries = view.getUint16(eocdOff + 10, true);
                var cdSize = view.getUint32(eocdOff + 12, true);
                var cdOffset = view.getUint32(eocdOff + 16, true);
                if (cdOffset + cdSize > bytes.length) {
                    return { ok: false, entries: [], executables: [], error: 'Повреждённый Central Directory в .zip' };
                }
                return this.parseZipCentralDirectory(bytes.subarray(cdOffset, cdOffset + cdSize), totalEntries);
            },

            readZipEntriesFromFile: function (file) {
                var self = this;
                if (!file || typeof file.arrayBuffer !== 'function') {
                    return Promise.resolve({ ok: false, entries: [], executables: [], error: 'File API недоступен' });
                }
                if (file.size <= 5 * 1024 * 1024 || typeof file.slice !== 'function') {
                    return file.arrayBuffer().then(function (buf) {
                        return self.parseZipEntries(buf);
                    });
                }
                var tailStart = Math.max(0, file.size - 65557);
                return file.slice(tailStart, file.size).arrayBuffer().then(function (tailBuf) {
                    var bytes = new Uint8Array(tailBuf);
                    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                    var eocdOff = -1;
                    for (var i = bytes.length - 22; i >= 0; i--) {
                        if (view.getUint32(i, true) === 0x06054b50) { eocdOff = i; break; }
                    }
                    if (eocdOff === -1) return { ok: false, entries: [], executables: [], error: 'EOCD не найден' };
                    var totalEntries = view.getUint16(eocdOff + 10, true);
                    var cdSize = view.getUint32(eocdOff + 12, true);
                    var cdOffset = view.getUint32(eocdOff + 16, true);
                    return file.slice(cdOffset, cdOffset + cdSize).arrayBuffer().then(function (cdBuf) {
                        return self.parseZipCentralDirectory(new Uint8Array(cdBuf), totalEntries);
                    });
                });
            },

            onZipEntryPointChange: function (ep) {
                var lower = String(ep || '').toLowerCase();
                var presetEl = document.getElementById('md-ai-preset');
                var argsEl = document.getElementById('md-ai-run-args');
                if (presetEl && (!argsEl || argsEl.dataset.userEdited !== '1')) {
                    if (lower.endsWith('.msi')) {
                        presetEl.value = 'msi';
                        this.onAiPresetChange('msi');
                    } else if (lower.endsWith('.ps1')) {
                        presetEl.value = 'ps1';
                        this.onAiPresetChange('ps1');
                    } else if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
                        presetEl.value = 'cmd';
                        this.onAiPresetChange('cmd');
                    }
                }
            },

            handleAiFileSelect: function (files) {
                var self = this;
                if (!files || !files[0]) return;
                var file = files[0];
                self.uploadedFile = { file: file, fileName: file.name, fileSize: file.size };
                self.uploadedFiles = [file];
                self.detectedFileSignature = null;
                self.inspectLocalInstallerSignature(file).then(function (sig) {
                    self.detectedFileSignature = sig;
                });

                var infoEl = document.getElementById('md-file-info');
                if (infoEl) {
                    infoEl.innerHTML = `
                        <div style="font-size: 20px; color: #34d399; margin-bottom: 4px;">✅ Файл готов к установке</div>
                        <div style="font-weight: 600; font-size: 14px;">${self.escapeHtml(file.name)} (${self.formatBytes(file.size)})</div>
                        <div style="font-size: 12px; color: #94a3b8; margin-top: 2px;">Выберите шаблон/ключи или при необходимости нажмите «🤖 Подобрать ключи ИИ».</div>
                    `;
                }

                var statusEl = document.getElementById('md-ai-detect-status');
                if (statusEl) { statusEl.style.display = 'none'; statusEl.innerHTML = ''; }

                var argsEl = document.getElementById('md-ai-run-args');
                var presetEl = document.getElementById('md-ai-preset');
                var lower = file.name.toLowerCase();
                var isZipFile = lower.endsWith('.zip');
                var isScriptFile = lower.endsWith('.ps1') || lower.endsWith('.bat') || lower.endsWith('.cmd') || lower.endsWith('.sh');
                self.setAiMode(isScriptFile ? 'script' : 'install');

                var zipWrap = document.getElementById('md-ai-zip-wrap');
                var zipSelect = document.getElementById('md-ai-zip-entrypoint');
                var zipStatus = document.getElementById('md-ai-zip-status');
                if (zipWrap) zipWrap.style.display = isZipFile ? '' : 'none';
                if (isZipFile && zipSelect) {
                    zipSelect.innerHTML = '<option value="">⏳ Сканирование .zip...</option>';
                    if (zipStatus) zipStatus.innerText = 'Чтение Central Directory архива...';
                    self.readZipEntriesFromFile(file).then(function (parsed) {
                        if (!parsed || !parsed.ok || !parsed.executables.length) {
                            zipSelect.innerHTML = '<option value="">-- Исполняемые файлы (.exe/.msi/.ps1/.bat/.cmd) не найдены --</option>';
                            if (zipStatus) zipStatus.innerText = (parsed && parsed.error) ? ('⚠️ ' + parsed.error) : '⚠️ В архиве нет поддерживаемых исполняемых файлов.';
                            return;
                        }
                        zipSelect.innerHTML = parsed.executables.map(function (ep) {
                            return '<option value="' + self.escapeHtml(ep) + '">' + self.escapeHtml(ep) + '</option>';
                        }).join('');
                        zipSelect.value = parsed.executables[0];
                        self.onZipEntryPointChange(parsed.executables[0]);
                        if (zipStatus) zipStatus.innerText = '✅ Найдено исполняемых файлов: ' + parsed.executables.length + ' (всего файлов: ' + parsed.entries.length + ')';
                    });
                }

                if (presetEl && (!argsEl || argsEl.dataset.userEdited !== '1')) {
                    if (lower.endsWith('.msi')) {
                        presetEl.value = 'msi';
                        self.onAiPresetChange('msi');
                    } else if (lower.endsWith('.ps1')) {
                        presetEl.value = 'ps1';
                        self.onAiPresetChange('ps1');
                    } else if (lower.endsWith('.bat') || lower.endsWith('.cmd')) {
                        presetEl.value = 'cmd';
                        self.onAiPresetChange('cmd');
                    } else if (lower.endsWith('.sh')) {
                        presetEl.value = 'custom';
                        self.onAiPresetChange('custom');
                    }
                }
            },

            renderSettingsTab: function () {
                var self = this;
                var body = document.getElementById('md-content-body');
                var footer = document.getElementById('md-footer-controls');

                body.innerHTML = `
                    <div style="text-align: center; padding: 40px; color: #94a3b8;">
                        <div style="font-size: 24px; margin-bottom: 8px;">⏳</div>
                        <div>Загрузка настроек ИИ...</div>
                    </div>
                `;

                self.sendServerAction('getSettings')
                    .then(function (data) {
                        var cfg = (data && data.settings) || {
                            aiBaseUrl: 'https://ai.starimg.ru/v1',
                            aiApiKey: '',
                            aiModel: 'gpt-6.2-sol',
                            aiMaxRetries: 2,
                            aiAutoClean: true,
                            aiVerificationTimeout: 180
                        };
                        self.pluginSettings = cfg;

                        body.innerHTML = `
                            <div class="md-card" style="border-left: 4px solid #38bdf8;">
                                <div class="md-section-title" style="color: #38bdf8;">⚙️ ПАРАМЕТРЫ ПОДКЛЮЧЕНИЯ К ИИ (OpenAI-совместимое API)</div>
                                <div style="display: flex; flex-direction: column; gap: 14px; margin-top: 12px;">
                                    <div>
                                        <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Базовый URL API (Base URL):</label>
                                        <input type="text" id="md-cfg-url" class="md-input" style="width: 100%; box-sizing: border-box;" value="${cfg.aiBaseUrl || 'https://ai.starimg.ru/v1'}" onclick="event.stopPropagation(); this.focus();">
                                        <div style="font-size: 11px; color: #64748b; margin-top: 2px;">Эндпоинт OpenAI-совместимого сервиса (например https://ai.starimg.ru/v1)</div>
                                    </div>
                                    <div>
                                        <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">API-Ключ (Bearer Token):</label>
                                        <div style="display: flex; gap: 8px;">
                                            <input type="password" id="md-cfg-key" class="md-input" style="flex: 1;" value="${cfg.aiApiKey || ''}" onclick="event.stopPropagation(); this.focus();">
                                            <button class="md-btn md-btn-secondary" onclick="var el = document.getElementById('md-cfg-key'); el.type = el.type === 'password' ? 'text' : 'password';">👁️</button>
                                        </div>
                                    </div>
                                    <div>
                                        <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Модель ИИ по умолчанию:</label>
                                        <div style="display: flex; gap: 8px; align-items: center;">
                                            <input type="text" id="md-cfg-model" class="md-input" style="flex: 1;" value="${cfg.aiModel || 'gpt-6.2-sol'}" onclick="event.stopPropagation(); this.focus();">
                                            <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 6px 10px;" onclick="document.getElementById('md-cfg-model').value = 'gpt-6.2-sol'">gpt-6.2-sol</button>
                                            <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 6px 10px;" onclick="document.getElementById('md-cfg-model').value = 'gpt-6-luna'">gpt-6-luna</button>
                                            <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 6px 10px;" onclick="document.getElementById('md-cfg-model').value = 'gpt-6.2-astra'">gpt-6.2-astra</button>
                                        </div>
                                    </div>
                                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
                                        <div>
                                            <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Таймаут запросов к ИИ (сек):</label>
                                            <input type="number" id="md-cfg-timeout" class="md-input" style="width: 100%; box-sizing: border-box;" value="${cfg.aiVerificationTimeout || 180}">
                                        </div>
                                        <div>
                                            <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Попыток самоисправления по умолчанию:</label>
                                            <select id="md-cfg-retries" class="md-select" style="width: 100%;">
                                                <option value="1" ${cfg.aiMaxRetries == 1 ? 'selected' : ''}>1</option>
                                                <option value="2" ${cfg.aiMaxRetries == 2 ? 'selected' : ''}>2</option>
                                                <option value="3" ${cfg.aiMaxRetries == 3 ? 'selected' : ''}>3</option>
                                            </select>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div id="md-cfg-status-box" style="margin-top: 12px; display: none;"></div>
                        `;

                        footer.innerHTML = `
                            <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.closeModal()">Закрыть</button>
                            <button class="md-btn md-btn-secondary" id="md-cfg-test-btn" onclick="window.MultiDeployPlugin.testAiConnection()">🧪 Проверить подключение к ИИ</button>
                            <button class="md-btn md-btn-success" id="md-cfg-save-btn" onclick="window.MultiDeployPlugin.saveAiSettings()">💾 Сохранить настройки</button>
                        `;
                    })
                    .catch(function (e) {
                        body.innerHTML = '<div style="color: #f87171; padding: 30px; text-align: center;">Ошибка загрузки настроек: ' + e.message + '</div>';
                    });
            },

            testAiConnection: function () {
                var self = this;
                var testBtn = document.getElementById('md-cfg-test-btn');
                var statusBox = document.getElementById('md-cfg-status-box');
                if (testBtn) { testBtn.disabled = true; testBtn.innerText = 'Проверка...'; }
                if (statusBox) statusBox.style.display = 'none';

                var payload = {
                    aiBaseUrl: document.getElementById('md-cfg-url').value.trim(),
                    aiApiKey: document.getElementById('md-cfg-key').value.trim(),
                    aiModel: document.getElementById('md-cfg-model').value.trim()
                };

                self.sendServerAction('aiTest', payload)
                .then(function (res) {
                    if (testBtn) { testBtn.disabled = false; testBtn.innerText = '🧪 Проверить подключение к ИИ'; }
                    if (!statusBox) return;
                    statusBox.style.display = 'block';
                    if (res.ok) {
                        statusBox.innerHTML = `
                            <div style="background: #064e3b; border: 1px solid #059669; color: #34d399; padding: 12px; border-radius: 6px; font-size: 13px;">
                                ✅ <strong>Подключение успешно!</strong> Модель <code>${res.model}</code> ответила за ${res.latencyMs} мс: "${res.reply}".
                            </div>
                        `;
                    } else {
                        statusBox.innerHTML = `
                            <div style="background: #7f1d1d; border: 1px solid #dc2626; color: #fca5a5; padding: 12px; border-radius: 6px; font-size: 13px;">
                                ❌ <strong>Ошибка подключения:</strong> ${res.error || 'Неизвестная ошибка'}
                            </div>
                        `;
                    }
                })
                .catch(function (e) {
                    if (testBtn) { testBtn.disabled = false; testBtn.innerText = '🧪 Проверить подключение к ИИ'; }
                    if (!statusBox) return;
                    statusBox.style.display = 'block';
                    statusBox.innerHTML = `
                        <div style="background: #7f1d1d; border: 1px solid #dc2626; color: #fca5a5; padding: 12px; border-radius: 6px; font-size: 13px;">
                            ❌ <strong>Сетевая ошибка:</strong> ${e.message}
                        </div>
                    `;
                });
            },

            saveAiSettings: function () {
                var self = this;
                var saveBtn = document.getElementById('md-cfg-save-btn');
                var statusBox = document.getElementById('md-cfg-status-box');
                if (saveBtn) { saveBtn.disabled = true; saveBtn.innerText = 'Сохранение...'; }

                var newCfg = {
                    aiBaseUrl: document.getElementById('md-cfg-url').value.trim(),
                    aiApiKey: document.getElementById('md-cfg-key').value.trim(),
                    aiModel: document.getElementById('md-cfg-model').value.trim(),
                    aiVerificationTimeout: parseInt(document.getElementById('md-cfg-timeout').value) || 180,
                    aiMaxRetries: parseInt(document.getElementById('md-cfg-retries').value) || 2
                };

                self.sendServerAction('saveSettings', { settings: newCfg })
                .then(function (res) {
                    if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '💾 Сохранить настройки'; }
                    if (!statusBox) return;
                    statusBox.style.display = 'block';
                    if (res.ok) {
                        statusBox.innerHTML = `
                            <div style="background: #064e3b; border: 1px solid #059669; color: #34d399; padding: 12px; border-radius: 6px; font-size: 13px;">
                                ✅ <strong>Настройки успешно сохранены!</strong>
                            </div>
                        `;
                    } else {
                        statusBox.innerHTML = `
                            <div style="background: #7f1d1d; border: 1px solid #dc2626; color: #fca5a5; padding: 12px; border-radius: 6px; font-size: 13px;">
                                ❌ <strong>Ошибка сохранения:</strong> ${res.error || 'Неизвестная ошибка'}
                            </div>
                        `;
                    }
                })
                .catch(function (e) {
                    if (saveBtn) { saveBtn.disabled = false; saveBtn.innerText = '💾 Сохранить настройки'; }
                    if (!statusBox) return;
                    statusBox.style.display = 'block';
                    statusBox.innerHTML = `
                        <div style="background: #7f1d1d; border: 1px solid #dc2626; color: #fca5a5; padding: 12px; border-radius: 6px; font-size: 13px;">
                            ❌ <strong>Ошибка:</strong> ${e.message}
                        </div>
                    `;
                });
            },

            addAiLog: function (node, text) {
                var time = new Date().toLocaleTimeString('ru-RU');
                var entry = '[' + time + '] ' + text;
                node.log = node.log || [];
                node.log.push(entry);
                if (node.log.length > 60) node.log.shift();
            },

            startAiDeployment: function () {
                var self = this;
                var targetIds = Object.keys(self.selectedNodes);

                if (targetIds.length === 0) {
                    alert('Пожалуйста, выберите хотя бы одну аптеку или компьютер.');
                    return;
                }
                var mode = (self.aiMode === 'script') ? 'script' : 'install';
                if (mode === 'script' && self.scriptSource === 'editor') {
                    var inLang = (document.getElementById('md-inline-lang') ? document.getElementById('md-inline-lang').value : 'ps1');
                    var inName = (document.getElementById('md-inline-name') ? document.getElementById('md-inline-name').value : '');
                    var inCode = (document.getElementById('md-inline-code') ? document.getElementById('md-inline-code').value : '');
                    var inChcp = !!(document.getElementById('md-inline-chcp') && document.getElementById('md-inline-chcp').checked);
                    if (!inCode.trim()) {
                        alert('Пожалуйста, введите код скрипта.');
                        return;
                    }
                    var built = self.buildInlineScriptFileData({ lang: inLang, name: inName, code: inCode, addChcp: inChcp });
                    var inlineFile = built.createFileObject();
                    self.uploadedFile = { file: inlineFile, fileName: built.fileName, fileSize: built.size };
                    self.uploadedFiles = [inlineFile];
                }
                if (!self.uploadedFile || !self.uploadedFile.file) {
                    alert('Пожалуйста, выберите установочный файл для развёртывания.');
                    return;
                }

                var destPath = document.getElementById('md-ai-dest-path').value.trim();
                var runArgs = document.getElementById('md-ai-run-args').value.trim();
                var expectedName = (document.getElementById('md-ai-expected-name') ? document.getElementById('md-ai-expected-name').value : '').trim();
                var expectedVersion = (document.getElementById('md-ai-expected-version') ? document.getElementById('md-ai-expected-version').value : '').trim();
                var expectedFile = (document.getElementById('md-ai-expected-file') ? document.getElementById('md-ai-expected-file').value : '').trim();
                var tag = (document.getElementById('md-ai-tag').value || '').trim();
                var selfHeal = document.getElementById('md-ai-self-heal').checked;
                var maxRetries = parseInt(document.getElementById('md-ai-max-retries').value) || 2;
                var autoClean = document.getElementById('md-ai-autoclean').checked;
                var upgradeMode = !!(document.getElementById('md-ai-upgrade-mode') && document.getElementById('md-ai-upgrade-mode').checked);
                var concurrency = parseInt(document.getElementById('md-ai-concurrency').value) || 3;
                var runAsUser = (document.getElementById('md-ai-run-as-user') ? parseInt(document.getElementById('md-ai-run-as-user').value, 10) : 0) || 0;
                var scriptTimeout = (document.getElementById('md-ai-script-timeout') ? parseInt(document.getElementById('md-ai-script-timeout').value, 10) : 120) || 120;
                var expectedOutput = (document.getElementById('md-ai-expected-output') ? document.getElementById('md-ai-expected-output').value : '').trim();
                var failOnStderr = !!(document.getElementById('md-ai-fail-on-stderr') && document.getElementById('md-ai-fail-on-stderr').checked);
                var preflightEnabled = !!(document.getElementById('md-ai-preflight') && document.getElementById('md-ai-preflight').checked);
                var blockingRaw = (document.getElementById('md-ai-blocking-processes') ? document.getElementById('md-ai-blocking-processes').value : '');
                var blockingProcesses = self.parseBlockingProcessesList(blockingRaw);
                var blockingProcessMode = (document.getElementById('md-ai-blocking-mode') ? document.getElementById('md-ai-blocking-mode').value : 'skip') === 'kill' ? 'kill' : 'skip';
                var canaryEnabled = !!(document.getElementById('md-ai-canary-enabled') && document.getElementById('md-ai-canary-enabled').checked);
                var canaryCount = canaryEnabled ? Math.max(1, Math.min(parseInt((document.getElementById('md-ai-canary-count') ? document.getElementById('md-ai-canary-count').value : '2'), 10) || 2, 3)) : 0;
                var selectedFileObj = (self.uploadedFiles || [self.uploadedFile.file])[0];
                var zipEntryPoint = '';
                if ((selectedFileObj.name || '').toLowerCase().endsWith('.zip')) {
                    var epRaw = document.getElementById('md-ai-zip-entrypoint') ? document.getElementById('md-ai-zip-entrypoint').value : '';
                    var epCheck = self.validateZipEntryPoint(epRaw);
                    if (!epCheck.ok) {
                        alert(epCheck.error);
                        return;
                    }
                    zipEntryPoint = epCheck.path;
                }

                var job = {
                    jobId: 'ai_' + Date.now(),
                    isAiAgent: true,
                    mode: mode,
                    startTime: Date.now(),
                    files: self.uploadedFiles || [self.uploadedFile.file],
                    fileIndex: 0,
                    file: selectedFileObj,
                    fileName: selectedFileObj.name,
                    fileSize: selectedFileObj.size,
                    zipEntryPoint: zipEntryPoint,
                    destPath: destPath,
                    runAfter: true,
                    runArgs: runArgs,
                    runAsUser: runAsUser ? 1 : 0,
                    scriptTimeout: Math.max(5, Math.min(scriptTimeout, 3600)),
                    expectedName: expectedName,
                    expectedVersion: expectedVersion,
                    expectedFile: expectedFile,
                    expectedOutput: expectedOutput,
                    failOnStderr: failOnStderr,
                    preflightEnabled: preflightEnabled,
                    blockingProcesses: blockingProcesses,
                    blockingProcessMode: blockingProcessMode,
                    canaryCount: canaryCount,
                    canaryPhase: (canaryCount > 0 && targetIds.length > canaryCount) ? 'running' : 'none',
                    canaryNodeIds: (canaryCount > 0 && targetIds.length > canaryCount) ? targetIds.slice(0, canaryCount) : [],
                    detectedSignature: self.detectedFileSignature || null,
                    webSearchResults: null,
                    tag: tag,
                    selfHeal: selfHeal,
                    maxRetries: maxRetries,
                    autoClean: autoClean,
                    upgradeMode: upgradeMode,
                    maxConcurrent: Math.max(1, Math.min(concurrency, 10)),
                    activeTransfers: 0,
                    totalCount: targetIds.length,
                    status: 'in_progress',
                    cancelled: false,
                    nodes: {},
                    aiReport: null
                };

                self.nodes.forEach(function (n) {
                    if (targetIds.indexOf(n._id) >= 0) {
                        job.nodes[n._id] = {
                            nodeId: n._id,
                            name: n.name || n._id,
                            os: n.os || '',
                            osdesc: n.osdesc || '',
                            ip: n.ip || '',
                            status: 'queued',
                            stageText: 'В очереди',
                            progress: 0,
                            bytesTransferred: 0,
                            speed: 0,
                            attempts: 1,
                            currentArgs: runArgs,
                            triedArgs: [],
                            exitCode: null,
                            error: null,
                            rebootRequired: false,
                            wrapperResult: null,
                            probeData: null,
                            aiVerdict: null,
                            tagAdded: false,
                            cleanedUp: false,
                            log: ['[ИИ-Агент] Добавлен в очередь развёртывания']
                        };
                    }
                });

                self.nativeJob = job;
                self.activeJobId = job.jobId;
                self.switchTab('monitor');
                self.startAiDeploymentExecution(job);
            },

            startAiDeploymentExecution: function (job) {
                var self = this;
                var allIds = Object.keys(job.nodes || {});
                if (job.canaryCount > 0 && allIds.length > job.canaryCount && !job.canaryPhase) {
                    job.canaryPhase = 'running';
                    job.canaryNodeIds = allIds.slice(0, job.canaryCount);
                }

                function schedule() {
                    if (job.cancelled) {
                        for (var cid in job.nodes) {
                            if (job.nodes[cid].status === 'queued' || job.nodes[cid].status === 'uploading' || job.nodes[cid].status === 'running') {
                                job.nodes[cid].status = 'failed';
                                job.nodes[cid].error = 'Отменено пользователем';
                                self.addAiLog(job.nodes[cid], '⏹️ Отменено пользователем');
                            }
                        }
                        job.status = 'cancelled';
                        self.storeNativeHistory(job);
                        self.updateMonitorUI(job);
                        return;
                    }

                    if (job.status === 'paused_canary') {
                        self.updateMonitorUI(job);
                        return;
                    }

                    while (job.activeTransfers < job.maxConcurrent) {
                        var candidateIds = (job.canaryPhase === 'running' && Array.isArray(job.canaryNodeIds))
                            ? job.canaryNodeIds
                            : Object.keys(job.nodes);
                        var nextNodeId = null;
                        for (var ci = 0; ci < candidateIds.length; ci++) {
                            var id = candidateIds[ci];
                            if (job.nodes[id] && job.nodes[id].status === 'queued') {
                                nextNodeId = id;
                                break;
                            }
                        }
                        if (!nextNodeId) break;

                        (function (nodeId) {
                            var node = job.nodes[nodeId];
                            job.activeTransfers++;
                            self.processAiNode(job, nodeId).then(function () {
                                job.activeTransfers--;
                                self.updateMonitorUI(job);
                                schedule();
                            });
                        })(nextNodeId);
                    }

                    if (job.canaryPhase === 'running' && job.activeTransfers === 0) {
                        var canaryPending = false;
                        var canarySucceeded = 0;
                        for (var k = 0; k < job.canaryNodeIds.length; k++) {
                            var cn = job.nodes[job.canaryNodeIds[k]];
                            if (!cn) continue;
                            if (cn.status === 'queued' || cn.status === 'uploading' || cn.status === 'running' || cn.status === 'probing' || cn.status === 'verifying' || cn.status === 'remediating') {
                                canaryPending = true;
                                break;
                            }
                            if (cn.status === 'completed') canarySucceeded++;
                        }
                        if (!canaryPending) {
                            if (canarySucceeded > 0) {
                                job.canaryPhase = 'passed';
                                schedule();
                                return;
                            } else {
                                job.canaryPhase = 'paused';
                                job.status = 'paused_canary';
                                self.updateMonitorUI(job);
                                return;
                            }
                        }
                    }

                    var hasPending = false;
                    for (var nid in job.nodes) {
                        var st = job.nodes[nid].status;
                        if (st === 'queued' || st === 'uploading' || st === 'running' || st === 'probing' || st === 'verifying' || st === 'remediating') {
                            hasPending = true;
                            break;
                        }
                    }

                    if (!hasPending && job.activeTransfers === 0 && job.status === 'in_progress') {
                        job.status = 'completed';
                        self.storeNativeHistory(job);
                        self.updateMonitorUI(job);
                        self.generateAiReport(job);
                    }

                    self.updateMonitorUI(job);
                }

                schedule();
            },

            resumeCanaryJob: function () {
                var self = this;
                if (!self.nativeJob || self.nativeJob.status !== 'paused_canary') return;
                self.nativeJob.canaryPhase = 'passed';
                self.nativeJob.status = 'in_progress';
                self.startAiDeploymentExecution(self.nativeJob);
            },

            processAiNode: function (job, nodeId) {
                var self = this;
                var node = job.nodes[nodeId];
                var maxAttempts = Math.min(3, Math.max(1, (job.maxRetries || 2) + 1));

                function runAttempt() {
                    if (job.cancelled) return Promise.resolve();

                    var argsToUse = node.currentArgs !== undefined ? node.currentArgs : (job.verifiedWorkingArgs !== undefined ? job.verifiedWorkingArgs : (job.runArgs || ''));
                    node.triedArgs = node.triedArgs || [];
                    if (node.triedArgs.indexOf(argsToUse) === -1) node.triedArgs.push(argsToUse);
                    var transferPromise;
                    if (node.fileDelivered) {
                        self.addAiLog(node, '⚡ Файл ' + job.fileName + ' уже доставлен без ошибок — пропускаем повторную передачу');
                        transferPromise = Promise.resolve();
                    } else {
                        node.status = 'uploading';
                        node.stageText = '📥 Передача файла (' + node.attempts + '-я попытка)...';
                        self.addAiLog(node, '📥 Начало передачи файла ' + job.fileName + ' (попытка ' + node.attempts + ' из ' + maxAttempts + ')');
                        self.updateMonitorUI(job);
                        transferPromise = self.sendNativeFile(job, nodeId).then(function () {
                            node.fileDelivered = true;
                        });
                    }

                    return transferPromise
                        .then(function () {
                            if (job.cancelled) throw new Error('Отменено');
                            node.progress = 100;
                            node.bytesTransferred = job.fileSize;
                            node.status = 'running';
                            var isScript = (job.mode === 'script');
                            node.stageText = isScript
                                ? ('📜 Выполнение скрипта (' + (argsToUse || 'без аргументов') + ')...')
                                : ('⚙️ Установка и проверка реестра (' + (argsToUse || 'silent') + ')...');
                            self.addAiLog(node, (isScript ? '📜 Запуск скрипт-враппера: ' : '⚙️ Запуск PowerShell-враппера: ') + job.fileName + (argsToUse ? (' ' + argsToUse) : ''));
                            self.updateMonitorUI(job);
                            return self.runAiInstallWrapper(job, nodeId, argsToUse);
                        })
                        .then(function (wrapperResult) {
                            if (job.cancelled) throw new Error('Отменено');
                            node.wrapperResult = wrapperResult;
                            node.exitCode = wrapperResult ? wrapperResult.exit_code : null;
                            if (wrapperResult && wrapperResult.log_tail !== undefined && wrapperResult.log_tail !== null) {
                                node.scriptOutput = String(wrapperResult.log_tail);
                            }

                            if (!wrapperResult) {
                                throw new Error('Враппер не вернул RESULT_JSON');
                            }

                            self.addAiLog(
                                node,
                                '📊 RESULT_JSON: status=' + wrapperResult.status +
                                ', installed=' + wrapperResult.installed +
                                ', exit_code=' + wrapperResult.exit_code +
                                (wrapperResult.app_name ? (', app="' + wrapperResult.app_name + ' ' + (wrapperResult.app_version || '') + '"') : '') +
                                (wrapperResult.file_verified ? ', file_verified=true' : '')
                            );
                            if (wrapperResult.log_tail) {
                                self.addAiLog(node, (job.mode === 'script' ? '📄 Вывод скрипта:\n' : '📄 Хвост лога:\n') + wrapperResult.log_tail);
                            }

                            if (wrapperResult.status === 'installed' || wrapperResult.status === 'installed_reboot_required') {
                                var isReboot = wrapperResult.status === 'installed_reboot_required' || wrapperResult.exit_code === 3010 || wrapperResult.exit_code === 1641;
                                var localVerdict;
                                if (job.mode === 'script') {
                                    var outPreview = wrapperResult.log_tail ? String(wrapperResult.log_tail).trim().slice(0, 140) : '';
                                    localVerdict = {
                                        summary: 'Скрипт выполнен (код ' + wrapperResult.exit_code + ')' + (outPreview ? (': ' + outPreview) : ''),
                                        root_cause: null,
                                        decision: null,
                                        alternative_args: null,
                                        remediation_action: null,
                                        recommendation: null
                                    };
                                } else {
                                    localVerdict = {
                                        summary: isReboot
                                            ? ('Установлено (требуется перезагрузка, код ' + wrapperResult.exit_code + '): ' + (wrapperResult.app_name || job.fileName) + (wrapperResult.app_version ? (' v' + wrapperResult.app_version) : ''))
                                            : ('Установлено: ' + (wrapperResult.app_name || job.fileName) + (wrapperResult.app_version ? (' v' + wrapperResult.app_version) : '') + ' (код ' + wrapperResult.exit_code + ')'),
                                        root_cause: null,
                                        decision: null,
                                        alternative_args: null,
                                        remediation_action: null,
                                        recommendation: isReboot ? 'Перезагрузите компьютер для завершения установки.' : null
                                    };
                                }
                                return Promise.resolve(localVerdict);
                            }

                            node.status = 'verifying';
                            node.stageText = '🤖 ИИ-оценка результата (RESULT_JSON)...';
                            self.updateMonitorUI(job);
                            return self.verifyAiInstallResult(job, node, wrapperResult, argsToUse);
                        })
                        .then(function (verdict) {
                            node.aiVerdict = verdict;
                            var w = node.wrapperResult;
                            self.addAiLog(node, '🤖 Наблюдатель ИИ [' + w.status + (verdict.root_cause ? (' / ' + verdict.root_cause) : '') + ']: ' + verdict.summary);
                            if (verdict.recommendation && !w.installed) {
                                self.addAiLog(node, '💡 Совет ИИ: ' + verdict.recommendation);
                            }

                            if (w.status === 'installed') {
                                if (node.attempts > 1) {
                                    job.verifiedWorkingArgs = argsToUse;
                                    self.addAiLog(node, '💡 Рабочие ключи "' + argsToUse + '" сохранены для остальных узлов очереди.');
                                }
                                return self.onAiNodeSuccess(job, nodeId, false);
                            }

                            if (w.status === 'installed_reboot_required') {
                                node.rebootRequired = true;
                                if (node.attempts > 1) {
                                    job.verifiedWorkingArgs = argsToUse;
                                    self.addAiLog(node, '💡 Рабочие ключи "' + argsToUse + '" сохранены для остальных узлов очереди.');
                                }
                                self.addAiLog(node, '🔄 Установка успешна (код ' + w.exit_code + ' — требуется перезагрузка хоста). Повторный запуск НЕ выполняется.');
                                return self.onAiNodeSuccess(job, nodeId, true);
                            }

                            if (self.canAiConfirmInstalled(w, verdict)) {
                                self.addAiLog(node, '✅ ИИ-Агент подтвердил успешную установку/обновление по журналу установщика (код ' + w.exit_code + ').');
                                if (node.attempts > 1) {
                                    job.verifiedWorkingArgs = argsToUse;
                                    self.addAiLog(node, '💡 Рабочие ключи "' + argsToUse + '" сохранены для остальных узлов очереди.');
                                }
                                var confirmReboot = (w.exit_code === 3010 || w.exit_code === 1641);
                                if (confirmReboot) node.rebootRequired = true;
                                return self.onAiNodeSuccess(job, nodeId, confirmReboot);
                            }

                            if (w.status === 'retry_busy') {
                                if (job.selfHeal && node.attempts < maxAttempts) {
                                    node.status = 'remediating';
                                    node.stageText = '⏳ Хост занят (код ' + w.exit_code + '), ожидание 45 сек перед повтором (' + node.attempts + '/' + maxAttempts + ')...';
                                    self.addAiLog(node, '⏳ Код ' + w.exit_code + ' (retry_busy): ожидание 45 сек и повтор с теми же ключами...');
                                    self.updateMonitorUI(job);
                                    return new Promise(function (resolve) { setTimeout(resolve, 45000); })
                                        .then(function () {
                                            node.attempts++;
                                            node.error = null;
                                        })
                                        .then(runAttempt);
                                }
                                node.status = 'failed';
                                node.stageText = '❌ Занято после ' + node.attempts + ' попыток (код ' + w.exit_code + ')';
                                node.error = 'Код ' + w.exit_code + ': установщик занят/файл заблокирован. ' + (w.log_tail || verdict.summary || '');
                                self.addAiLog(node, '❌ ' + node.error);
                                return;
                            }

                            // status === 'failed'
                            node.attemptHistory = node.attemptHistory || [];
                            node.attemptHistory.push({
                                attempt: node.attempts,
                                args: argsToUse,
                                exit_code: w.exit_code,
                                root_cause: verdict && verdict.root_cause,
                                summary: verdict && verdict.summary
                            });

                            var aiDecision = (verdict && verdict.decision) ? verdict.decision : '';
                            if (job.mode === 'script') {
                                aiDecision = (aiDecision === 'retry_same_args' && verdict && verdict.remediation_action) ? 'retry_same_args' : 'stop_fail';
                            } else {
                                if (!aiDecision && verdict && (verdict.root_cause === 'prerequisite' || verdict.root_cause === 'permissions' || verdict.root_cause === 'antivirus' || (verdict.root_cause === 'already_installed' && !job.upgradeMode))) {
                                    aiDecision = 'stop_fail';
                                }
                                if (job.upgradeMode && (w.exit_code === 1638 || (verdict && verdict.root_cause === 'already_installed')) && aiDecision === 'stop_fail') {
                                    aiDecision = (verdict && verdict.alternative_args) ? 'retry_new_args' : 'retry_same_args';
                                }
                            }

                            if (aiDecision === 'stop_fail') {
                                self.addAiLog(node, job.mode === 'script'
                                    ? ('🛑 Выполнение скрипта остановлено (код ' + w.exit_code + '). Подбор ключей установки в режиме скрипта отключён.')
                                    : ('🛑 ИИ-Агент остановил повторные попытки: причина не устраняется сменой ключей (' + (verdict.root_cause || 'external') + ').'));
                            } else if (job.selfHeal && node.attempts < maxAttempts) {
                                node.status = 'remediating';
                                if (aiDecision === 'retry_same_args') {
                                    node.currentArgs = argsToUse;
                                    self.addAiLog(node, '🔁 ИИ-Агент решил повторить с теми же параметрами после подготовки узла: "' + argsToUse + '"');
                                } else {
                                    var altArgs = self.getNextAlternativeSilentArgs(job.fileName, argsToUse, node.attempts, verdict, node.triedArgs, job.detectedSignature, job.upgradeMode, w.exit_code, job.mode);
                                    if (altArgs !== null && altArgs !== argsToUse) {
                                        node.currentArgs = altArgs;
                                        self.addAiLog(node, '🛠️ Смена тихих ключей для следующей попытки: "' + argsToUse + '" → "' + altArgs + '"');
                                    }
                                }
                                if (verdict && (verdict.root_cause === 'corrupted' || w.exit_code === -1)) {
                                    node.fileDelivered = false;
                                }
                                node.stageText = '🛠️ Самоисправление и повтор (' + node.attempts + '/' + maxAttempts + ')...';
                                self.updateMonitorUI(job);
                                return self.applyAiRemediation(job, nodeId, verdict)
                                    .then(function () {
                                        node.attempts++;
                                        if (!node.fileDelivered) {
                                            node.progress = 0;
                                            node.bytesTransferred = 0;
                                        }
                                        node.error = null;
                                        return new Promise(function (resolve) { setTimeout(resolve, 4000); });
                                    })
                                    .then(runAttempt);
                            }

                            node.status = 'failed';
                            node.stageText = (job.mode === 'script' ? '❌ Ошибка скрипта (код ' : '❌ Установка не подтверждена (код ') + w.exit_code + ')';
                            node.error = 'exit_code=' + w.exit_code + '; ' + (verdict.summary || (job.mode === 'script' ? 'Ошибка выполнения скрипта' : 'Не найдено в реестре')) + (w.log_tail ? (' | Лог: ' + w.log_tail) : '');
                            self.addAiLog(node, '❌ Все ' + node.attempts + ' попытки исчерпаны. Диагностика: ' + node.error);
                        })
                        .catch(function (err) {
                            if (job.cancelled) return;
                            self.addAiLog(node, '⚠️ Ошибка выполнения: ' + err.message);
                            if (job.selfHeal && node.attempts < maxAttempts) {
                                node.status = 'remediating';
                                node.stageText = '🛠️ Повтор после сбоя (' + node.attempts + '/' + maxAttempts + ')...';
                                self.updateMonitorUI(job);
                                return self.applyAiRemediation(job, nodeId, { action: 'kill_and_retry' })
                                    .then(function () {
                                        node.attempts++;
                                        node.progress = 0;
                                        node.bytesTransferred = 0;
                                        return new Promise(function (resolve) { setTimeout(resolve, 4000); });
                                    })
                                    .then(runAttempt);
                            }
                            node.status = 'failed';
                            node.stageText = '❌ Ошибка';
                            node.error = err.message;
                        });
                }

                function startWithPreflight() {
                    if (!job.preflightEnabled || node.fileDelivered) {
                        return runAttempt();
                    }
                    node.status = 'probing';
                    node.stageText = '⚡ Pre-flight проверка узла...';
                    self.addAiLog(node, '⚡ Запуск Pre-flight проверки (ПО / свободное место / блокирующие процессы)...');
                    self.updateMonitorUI(job);

                    return self.runAiPreflightCheck(job, nodeId).then(function (pf) {
                        if (job.cancelled) return;
                        if (!pf) {
                            self.addAiLog(node, '⚠️ Pre-flight проверка не вернула результат — продолжаем развёртывание.');
                            return runAttempt();
                        }
                        if (pf.already_installed && !job.upgradeMode) {
                            node.bytesTransferred = 0;
                            node.progress = 100;
                            node.preflightSkippedTransfer = true;
                            self.addAiLog(node, '⚡ Уже установлено (' + (pf.app_name || job.expectedName || 'ПО') + (pf.app_version ? (' v' + pf.app_version) : '') + ') — передача файла пропущена (0 байт).');
                            return self.onAiNodeSuccess(job, nodeId, false).then(function () {
                                node.stageText = '⚡ Уже установлено' + (node.tagAdded ? ' (тег присвоен)' : '');
                            });
                        }
                        if (pf.low_disk) {
                            var freeMb = pf.free_bytes !== null && pf.free_bytes !== undefined ? Math.round(pf.free_bytes / (1024 * 1024)) : '?';
                            var reqMb = pf.required_bytes ? Math.round(pf.required_bytes / (1024 * 1024)) : '?';
                            node.status = 'failed';
                            node.stageText = '❌ Недостаточно места на диске';
                            node.error = 'Недостаточно свободного места: доступно ' + freeMb + ' МБ, требуется ' + reqMb + ' МБ';
                            self.addAiLog(node, '❌ Pre-flight: ' + node.error + ' — передача файла отменена.');
                            return;
                        }
                        if (Array.isArray(pf.blocking_killed) && pf.blocking_killed.length > 0) {
                            self.addAiLog(node, '🔪 Pre-flight: закрыты блокирующие процессы: ' + pf.blocking_killed.join(', '));
                        }
                        if (Array.isArray(pf.blocking_running) && pf.blocking_running.length > 0) {
                            node.status = 'skipped';
                            node.stageText = '⏸️ Пропущен (занят: ' + pf.blocking_running.join(', ') + ')';
                            node.error = 'Запущены блокирующие процессы: ' + pf.blocking_running.join(', ');
                            self.addAiLog(node, '⏸️ Pre-flight: ' + node.error + ' — передача файла пропущена.');
                            return;
                        }
                        return runAttempt();
                    });
                }

                return startWithPreflight();
            },

            onAiNodeSuccess: function (job, nodeId, rebootRequired) {
                var self = this;
                var node = job.nodes[nodeId];

                var p = Promise.resolve();

                if (job.tag && job.tag.trim()) {
                    var tagVal = job.tag.trim();
                    node.stageText = '🏷️ Добавление тега [' + tagVal + '] в MeshCentral...';
                    self.updateMonitorUI(job);
                    p = p.then(function () {
                        // Also send native changedevice command so MeshCentral's UI & server cache sync immediately
                        try {
                            var liveNode = (typeof getNodeFromId === 'function') ? getNodeFromId(nodeId) : null;
                            var baseTags = (liveNode && Array.isArray(liveNode.tags)) ? liveNode.tags.slice() : [];
                            if (baseTags.indexOf(tagVal) === -1) {
                                baseTags.push(tagVal);
                                baseTags.sort();
                                var ms = (typeof meshserver !== 'undefined' && meshserver) ? meshserver : window.meshserver;
                                if (ms && typeof ms.send === 'function') {
                                    ms.send({ action: 'changedevice', nodeid: nodeId, tags: baseTags });
                                }
                            }
                        } catch (ce) {}
                        return self.sendServerAction('addTag', { nodeId: nodeId, tag: tagVal })
                        .then(function (res) {
                            if (res.ok) {
                                node.tagAdded = true;
                                self.addAiLog(node, '🏷️ Тег [' + tagVal + '] успешно добавлен устройству в MeshCentral');
                                self.nodes.forEach(function (n) {
                                    if (n._id === nodeId) {
                                        n.tags = n.tags || [];
                                        if (n.tags.indexOf(tagVal) === -1) n.tags.push(tagVal);
                                    }
                                });
                            } else {
                                self.addAiLog(node, '⚠️ Не удалось добавить тег: ' + (res.error || 'ошибка'));
                            }
                        })
                        .catch(function (e) {
                            self.addAiLog(node, '⚠️ Ошибка запроса тега: ' + e.message);
                        });
                    });
                }

                if (job.autoClean && node.fileDelivered) {
                    p = p.then(function () {
                        node.stageText = '🧹 Удаление временного файла...';
                        self.updateMonitorUI(job);
                        return self.cleanRemoteFile(job, nodeId);
                    });
                }

                return p.then(function () {
                    node.status = 'completed';
                    node.progress = 100;
                    if (job.mode === 'script') {
                        node.stageText = '✅ Скрипт выполнен' + (node.tagAdded ? ' (тег присвоен)' : '');
                        self.addAiLog(node, '🎉 Завершено успешно! Скрипт выполнен.');
                    } else {
                        node.stageText = (rebootRequired ? '🔄 Установлено (требуется перезагрузка)' : '✅ Успешно установлено') + (node.tagAdded ? ' (тег присвоен)' : '');
                        self.addAiLog(node, rebootRequired ? '🎉 Завершено! ПО установлено, требуется перезагрузка ПК.' : '🎉 Завершено успешно! ПО установлено.');
                    }
                });
            },

            encodePowerShellUtf16LE: function (script) {
                var bytes = '';
                for (var i = 0; i < script.length; i++) {
                    var code = script.charCodeAt(i);
                    bytes += String.fromCharCode(code & 255, code >>> 8);
                }
                return btoa(bytes);
            },

            buildWindowsInstallWrapperScript: function (opts) {
                var fullPath = (opts && opts.fullPath ? String(opts.fullPath) : '').replace(/'/g, "''");
                var runArgs = (opts && opts.runArgs ? String(opts.runArgs) : '').replace(/'/g, "''");
                var expectedName = (opts && opts.expectedName ? String(opts.expectedName) : '').replace(/'/g, "''");
                var expectedVersion = (opts && opts.expectedVersion ? String(opts.expectedVersion) : '').replace(/'/g, "''");
                var expectedFile = (opts && opts.expectedFile ? String(opts.expectedFile) : '').replace(/'/g, "''");

                return [
                    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';",
                    "$f='" + fullPath + "';$a='" + runArgs + "';$en='" + expectedName + "';$ev='" + expectedVersion + "';$ef='" + expectedFile + "';",
                    "function _mdu{$m=@{};foreach($p in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')){gp $p -EA 0|%{if($_.PSPath){$m[[string]$_.PSPath]=@{N=[string]$_.DisplayName;V=[string]$_.DisplayVersion}}}};return $m};",
                    "function _mds{$s=@{};gsv -EA 0|%{$s[[string]$_.Name]=[string]$_.DisplayName};return $s};",
                    "$b=_mdu;$bs=_mds;$gid=[guid]::NewGuid().ToString('N');$lf=$null;$so=\"$env:TEMP\\mdo_$gid.log\";$se=\"$env:TEMP\\mde_$gid.log\";$ec=0;$pe=$null;",
                    "try{if($f.ToLower().EndsWith('.msi')){$lf=\"$env:TEMP\\md_$gid.log\";$mf=if($a){$a}else{'/qn /norestart'};$p=saps 'msiexec.exe' -ArgumentList \"/i `\"$f`\" $mf /L*V `\"$lf`\"\" -PassThru -Wait -WindowStyle Hidden}else{if($a){$p=saps $f -ArgumentList $a -RedirectStandardOutput $so -RedirectStandardError $se -PassThru -Wait -WindowStyle Hidden}else{$p=saps $f -RedirectStandardOutput $so -RedirectStandardError $se -PassThru -Wait -WindowStyle Hidden}};if($p -and $null -ne $p.ExitCode){$ec=$p.ExitCode}}catch{$ec=-1;$pe=$_.Exception.Message};",
                    "$ok=$false;$an=$null;$av=$null;$fv=$false;",
                    "for($t=0;$t -le 45;$t+=3){$af=_mdu;foreach($k in $af.Keys){$e=$af[$k];if(-not $e.N){continue};if((-not $b.ContainsKey($k)) -or ($b[$k].V -ne $e.V) -or ($en -and $ev -and ($e.N -like \"*$en*\") -and ($e.V -eq $ev))){$ok=$true;$an=$e.N;$av=if($e.V){$e.V}else{$null};break}};if(-not $ok){$as=_mds;foreach($sk in $as.Keys){if(-not $bs.ContainsKey($sk)){$ok=$true;$an='Service: '+$as[$sk];break}}};if($ef -and (Test-Path -LiteralPath $ef)){$fv=$true;$ok=$true};if($ok){break};if($t -lt 45){sleep 3}};",
                    "if($ef -and -not $fv -and (Test-Path -LiteralPath $ef)){$fv=$true};",
                    "$lt=$null;if(-not $ok){$pts=@();if($lf -and (Test-Path -LiteralPath $lf)){try{$ls=gc -LiteralPath $lf -Tail 15 -EA 0;if($ls){$pts+=$ls}}catch{}};foreach($rf in @($se,$so)){if(Test-Path -LiteralPath $rf){try{$rs=gc -LiteralPath $rf -Tail 10 -EA 0;if($rs){$pts+=$rs}}catch{}}};if($pts.Count -gt 0){$lt=($pts|select -Last 15) -join \"`n\"}elseif($pe){$lt=$pe}};",
                    "rm $so,$se -Force -EA 0;",
                    "$st='failed';if($ok -and ($ec -in @(3010,1641))){$st='installed_reboot_required'}elseif($ok){$st='installed'}elseif((-not $ok) -and ($ec -in @(1618,32))){$st='retry_busy'};",
                    "Write-Output ('RESULT_JSON:'+([ordered]@{status=$st;installed=[bool]$ok;exit_code=[int]$ec;app_name=$an;app_version=$av;file_verified=[bool]$fv;log_tail=$lt}|ConvertTo-Json -Compress))"
                ].join('');
            },

            buildWindowsZipWrapperScript: function (opts) {
                var v = this.validateZipEntryPoint(opts && opts.entryPoint);
                if (!v.ok) {
                    throw new Error(v.error);
                }
                var fullPath = (opts && opts.fullPath ? String(opts.fullPath) : '').replace(/'/g, "''");
                var entryRel = v.winPath.replace(/'/g, "''");
                var runArgs = (opts && opts.runArgs ? String(opts.runArgs) : '').replace(/'/g, "''");
                var expectedName = (opts && opts.expectedName ? String(opts.expectedName) : '').replace(/'/g, "''");
                var expectedVersion = (opts && opts.expectedVersion ? String(opts.expectedVersion) : '').replace(/'/g, "''");
                var expectedFile = (opts && opts.expectedFile ? String(opts.expectedFile) : '').replace(/'/g, "''");

                return [
                    "[Console]::OutputEncoding=$OutputEncoding=[Text.Encoding]::UTF8;$ErrorActionPreference='Stop';",
                    "$f='" + fullPath + "';$epr='" + entryRel + "';$a='" + runArgs + "';$en='" + expectedName + "';$ev='" + expectedVersion + "';$ef='" + expectedFile + "';",
                    "function _mdu{$m=@{};$x='\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*';$s='\\SOFTWARE';@(\"HKLM:$s$x\",\"HKLM:$s\\WOW6432Node$x\",\"HKCU:$s$x\")|%{gp $_ -EA 0}|%{if($_.PSPath){$m[$_.PSPath]=@{N=$_.DisplayName;V=$_.DisplayVersion}}};$m};",
                    "function _mds{$s=@{};gsv -EA 0|%{$s[$_.Name]=$_.DisplayName};$s};",
                    "$b=_mdu;$bs=_mds;$g=\"$PID$(random)\";$tp=$env:TEMP;$xd=\"$tp\\md_$g\";$so=\"$tp\\o_$g.log\";$se=\"$tp\\e_$g.log\";$lf=$pe=$an=$av=$null;$ec=$sc=0;$ok=$fv=$false;",
                    "try{Add-Type -A System.IO.Compression.FileSystem;[IO.Compression.ZipFile]::ExtractToDirectory($f,$xd);$ep=Join-Path $xd $epr;if($ep.Contains('..') -or -not(Test-Path -LiteralPath $ep)){throw 'Bad entry'};$el=$ep.ToLower();$sc=($el -match '\\.(ps1|bat|cmd)$');",
                    "$sp=@{PassThru=$true;Wait=$true;WindowStyle='Hidden';RedirectStandardOutput=$so;RedirectStandardError=$se};",
                    "if($el.EndsWith('.msi')){$lf=\"$tp\\md_$g.log\";$mf=if($a){$a}else{'/qn /norestart'};$p=saps msiexec \"/i `\"$ep`\" $mf /L*V `\"$lf`\"\" -PassThru -Wait -WindowStyle Hidden}",
                    "elseif($el.EndsWith('.ps1')){$sp.FilePath='powershell.exe';$sp.ArgumentList=\"-NoP -NonI -EP Bypass -File `\"$ep`\"\"+(if($a){\" $a\"}else{''});$p=saps @sp}",
                    "elseif($el -match '\\.(bat|cmd)$'){$sp.FilePath='cmd.exe';$sp.ArgumentList=if($a){\"/d /s /c `\"`\"$ep`\" $a`\"\"}else{\"/d /s /c `\"`\"$ep`\"`\"\"};$p=saps @sp}",
                    "else{$sp.FilePath=$ep;if($a){$sp.ArgumentList=$a};$p=saps @sp};",
                    "if($p -and $null -ne $p.ExitCode){$ec=$p.ExitCode};",
                    "if($sc){if($ec -eq 0){$ok=$true};if($ef){$fv=Test-Path -LiteralPath $ef;if(-not $fv){$ok=$false}}}else{for($t=0;$t -le 45;$t+=3){$af=_mdu;foreach($k in $af.Keys){$e=$af[$k];if(-not $e.N){continue};if((-not $b[$k]) -or ($b[$k].V -ne $e.V) -or ($en -and $ev -and ($e.N -like \"*$en*\") -and ($e.V -eq $ev))){$ok=$true;$an=$e.N;$av=if($e.V){$e.V}else{$null};break}};if(-not $ok){$as=_mds;foreach($sk in $as.Keys){if(-not $bs[$sk]){$ok=$true;$an='Service: '+$as[$sk];break}}};if($ef -and (Test-Path -LiteralPath $ef)){$fv=$true;$ok=$true};if($ok){break};if($t -lt 45){sleep 3}}}}catch{$ec=-1;$pe=$_.Exception.Message};",
                    "$lt=if(-not $ok -or $sc){$pts=@($lf,$se,$so|?{$_ -and (Test-Path $_)}|%{gc $_ -Tail 10 -EA 0});if($pts){($pts|select -Last 15) -join \"`n\"}else{$pe}};",
                    "rm $xd -Recurse -Force -EA 0;rm $so,$se -Force -EA 0;",
                    "$st='failed';if($ok -and ($ec -in 3010,1641)){$st='installed_reboot_required'}elseif($ok){$st='installed'}elseif($ec -in 1618,32){$st='retry_busy'};",
                    "'RESULT_JSON:'+(@{status=$st;installed=[bool]$ok;exit_code=[int]$ec;app_name=$an;app_version=$av;file_verified=[bool]$fv;log_tail=$lt}|ConvertTo-Json -Compress)"
                ].join('');
            },

            parseBlockingProcessesList: function (raw) {
                if (Array.isArray(raw)) {
                    return raw.map(function (s) { return String(s || '').trim(); }).filter(function (s) { return /^[A-Za-z0-9._\-]+$/.test(s); });
                }
                return String(raw || '').split(/[,;\r\n]+/).map(function (s) { return s.trim(); }).filter(function (s) { return /^[A-Za-z0-9._\-]+$/.test(s); });
            },

            buildWindowsPreflightScript: function (opts) {
                var expectedName = (opts && opts.expectedName ? String(opts.expectedName) : '').replace(/'/g, "''");
                var expectedVersion = (opts && opts.expectedVersion ? String(opts.expectedVersion) : '').replace(/'/g, "''");
                var upgradeMode = (opts && opts.upgradeMode) ? '1' : '0';
                var destPath = (opts && opts.destPath ? String(opts.destPath) : 'C:\\Temp').replace(/'/g, "''");
                var requiredBytes = Math.max(0, Number((opts && opts.requiredBytes) || 0) || 0);
                var procs = this.parseBlockingProcessesList(opts && opts.blockingProcesses);
                var procMode = (opts && opts.blockingProcessMode === 'kill') ? 'kill' : 'skip';
                var procLiterals = procs.map(function (p) { return "'" + p.replace(/\.exe$/i, '').replace(/'/g, "''") + "'"; }).join(',');

                return [
                    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;$ErrorActionPreference='SilentlyContinue';",
                    "$en='" + expectedName + "';$ev='" + expectedVersion + "';$up='" + upgradeMode + "';$dp='" + destPath + "';$rb=[int64]" + requiredBytes + ";$pm='" + procMode + "';$ps=@(" + procLiterals + ");",
                    "$alr=$false;$an=$null;$av=$null;",
                    "if($en -and $up -ne '1'){foreach($p in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')){gp $p -EA 0|%{if($_.DisplayName -and ($_.DisplayName -like \"*$en*\") -and (-not $ev -or [string]$_.DisplayVersion -eq $ev)){$alr=$true;$an=[string]$_.DisplayName;$av=if($_.DisplayVersion){[string]$_.DisplayVersion}else{$null};break}};if($alr){break}}};",
                    "$drv=if($dp -match '^([A-Za-z]):'){$matches[1]}elseif($env:SystemDrive){$env:SystemDrive.Substring(0,1)}else{'C'};",
                    "$dObj=Get-PSDrive -Name $drv -EA 0;$fb=if($dObj -and $null -ne $dObj.Free){[int64]$dObj.Free}else{$null};$ld=($null -ne $fb -and $rb -gt 0 -and $fb -lt $rb);",
                    "$br=@();$bk=@();",
                    "if($ps.Count -gt 0){$found=@(Get-Process -Name $ps -EA 0|Select-Object -ExpandProperty ProcessName -Unique);if($found.Count -gt 0){if($pm -eq 'kill'){Stop-Process -Name $found -Force -EA 0;Start-Sleep -Milliseconds 300;$rem=@(Get-Process -Name $found -EA 0|Select-Object -ExpandProperty ProcessName -Unique);$bk=@($found|Where-Object{$rem -notcontains $_});$br=$rem}else{$br=$found}}};",
                    "Write-Output ('RESULT_JSON:'+([ordered]@{already_installed=[bool]$alr;app_name=$an;app_version=$av;free_bytes=$fb;required_bytes=$rb;low_disk=[bool]$ld;blocking_running=@($br);blocking_killed=@($bk)}|ConvertTo-Json -Compress))"
                ].join('');
            },

            buildLinuxPreflightCommand: function (opts) {
                var destPath = (opts && opts.destPath ? String(opts.destPath) : '/tmp').replace(/'/g, "'\\''");
                var requiredBytes = Math.max(0, Number((opts && opts.requiredBytes) || 0) || 0);
                var procs = this.parseBlockingProcessesList(opts && opts.blockingProcesses);
                var procMode = (opts && opts.blockingProcessMode === 'kill') ? 'kill' : 'skip';
                var procCheck = '';
                if (procs.length > 0) {
                    var safeList = procs.map(function (p) { return p.replace(/'/g, "'\\''"); }).join(' ');
                    procCheck = "for p in " + safeList + "; do if pgrep -x \"$p\" >/dev/null 2>&1; then " +
                        (procMode === 'kill'
                            ? "pkill -9 -x \"$p\" >/dev/null 2>&1; if pgrep -x \"$p\" >/dev/null 2>&1; then md_br=\"$md_br${md_br:+,}\\\"$p\\\"\"; else md_bk=\"$md_bk${md_bk:+,}\\\"$p\\\"\"; fi;"
                            : "md_br=\"$md_br${md_br:+,}\\\"$p\\\"\";") +
                        " fi; done;";
                }
                return "md_fb=$(df -B1 '" + destPath + "' 2>/dev/null | awk 'NR==2{print $4}'); [ -z \"$md_fb\" ] && md_fb=$(df -B1 /tmp 2>/dev/null | awk 'NR==2{print $4}'); md_ld=false; if [ -n \"$md_fb\" ] && [ \"$md_fb\" -lt " + requiredBytes + " ] 2>/dev/null; then md_ld=true; fi; md_br=''; md_bk=''; " + procCheck + " printf '\\nRESULT_JSON:{\"already_installed\":false,\"app_name\":null,\"app_version\":null,\"free_bytes\":%s,\"required_bytes\":%d,\"low_disk\":%s,\"blocking_running\":[%s],\"blocking_killed\":[%s]}\\n' \"${md_fb:-0}\" " + requiredBytes + " \"$md_ld\" \"$md_br\" \"$md_bk\"";
            },

            runAiPreflightCheck: function (job, nodeId) {
                var self = this;
                var node = job.nodes[nodeId];
                var target = self.getNativeTarget(job, node);
                var isZip = (job.fileName || '').toLowerCase().endsWith('.zip');
                var requiredBytes = ((isZip ? 3 : 2) * (job.fileSize || 0)) + (100 * 1024 * 1024);
                var preflightOpts = {
                    expectedName: job.expectedName || '',
                    expectedVersion: job.expectedVersion || '',
                    upgradeMode: !!job.upgradeMode,
                    destPath: target.directory || (target.isWindows ? 'C:\\Temp' : '/tmp'),
                    requiredBytes: requiredBytes,
                    blockingProcesses: job.blockingProcesses || [],
                    blockingProcessMode: job.blockingProcessMode || 'skip'
                };
                var command = target.isWindows
                    ? ('powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + self.encodePowerShellUtf16LE(self.buildWindowsPreflightScript(preflightOpts)))
                    : self.buildLinuxPreflightCommand(preflightOpts);

                return new Promise(function (resolve) {
                    var socket = (typeof meshserver !== 'undefined' && meshserver) ? meshserver.socket : null;
                    if (!socket || !socket.addEventListener || !socket.removeEventListener) {
                        return resolve(null);
                    }
                    var token = Array.from(crypto.getRandomValues(new Uint8Array(12)), function (x) { return x.toString(16).padStart(2, '0'); }).join('');
                    var responseId = 'multideploy-ai-pre-' + token;
                    var done = false;
                    var timer;
                    function finish(res) {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        socket.removeEventListener('message', onMessage);
                        resolve(res);
                    }
                    function onMessage(event) {
                        var message;
                        try { message = JSON.parse(event.data); } catch (e) { return; }
                        if (message.responseid !== responseId) return;
                        if (message.action === 'runcommands') {
                            if (message.result !== 'OK') finish(null);
                            return;
                        }
                        if (message.action !== 'msg' || message.type !== 'runcommands') return;
                        finish(self.parseWrapperResultJson(String(message.result || '')));
                    }
                    socket.addEventListener('message', onMessage);
                    timer = setTimeout(function () { finish(null); }, 30000);
                    try {
                        meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: target.isWindows ? 1 : 3, runAsUser: 0, cmds: command, reply: true, responseid: responseId });
                    } catch (e) { finish(null); }
                });
            },

            buildWindowsScriptWrapperScript: function (opts) {
                var fullPath = (opts && opts.fullPath ? String(opts.fullPath) : '').replace(/'/g, "''");
                var runArgs = (opts && opts.runArgs ? String(opts.runArgs) : '').replace(/'/g, "''");
                var expectedOutput = (opts && opts.expectedOutput ? String(opts.expectedOutput) : '').replace(/'/g, "''");
                var expectedFile = (opts && opts.expectedFile ? String(opts.expectedFile) : '').replace(/'/g, "''");
                var failOnStderr = (opts && opts.failOnStderr) ? '1' : '0';
                var timeoutSec = Math.max(5, Math.min(parseInt((opts && opts.scriptTimeout) || 120, 10) || 120, 3600));
                var nodeNameB64 = (opts && opts.nodeName) ? this.encodeUtf8Base64(String(opts.nodeName)) : '';
                var nodeIpB64 = (opts && opts.nodeIp) ? this.encodeUtf8Base64(String(opts.nodeIp)) : '';
                var envSet = '';
                if (nodeNameB64) envSet += "$env:MD_NODE_NAME=$u.GetString([Convert]::FromBase64String('" + nodeNameB64 + "'));";
                if (nodeIpB64) envSet += "$env:MD_NODE_IP=$u.GetString([Convert]::FromBase64String('" + nodeIpB64 + "'));";

                return [
                    "[Console]::OutputEncoding=$OutputEncoding=$u=[Text.Encoding]::UTF8;$ErrorActionPreference=1;" + envSet,
                    "$ok=$fv=$false;$ec=0;$lt='';",
                    "try{",
                    "$f='" + fullPath + "';$a='" + runArgs + "';$eo='" + expectedOutput + "';$ef='" + expectedFile + "';$fs='" + failOnStderr + "';$to=" + timeoutSec + ";",
                    "$g=\"$PID$(random)\";$so=\"$env:TEMP\\mdso_$g.log\";$se=\"$env:TEMP\\mdse_$g.log\";$pe=$p=$null;",
                    "try{$fl=$f.ToLower();$ex=$f;$al=$a;if($fl.EndsWith('.ps1')){$ic=\"[Console]::OutputEncoding=[Text.Encoding]::UTF8;`$ErrorActionPreference=1;`$ProgressPreference=0;try{& '$($f.Replace('''',''''''))' $a;if(`$LASTEXITCODE){exit `$LASTEXITCODE}}catch{[Console]::Error.WriteLine(`$_);if(`$LASTEXITCODE){exit `$LASTEXITCODE}else{exit 1}}\";$ex='powershell.exe';$al='-NoP -NonI -EP Bypass -Command \"'+$ic.Replace('\"','\\\"')+'\"'}elseif($fl.EndsWith('.bat') -or $fl.EndsWith('.cmd')){$ex='cmd.exe';$al=if($a){\"/d /s /c `\"`\"$f`\" $a`\"\"}else{\"/d /s /c `\"`\"$f`\"`\"\"}};$sp=@{FilePath=$ex;RedirectStandardOutput=$so;RedirectStandardError=$se;PassThru=$true;WindowStyle='Hidden'};if($al){$sp.ArgumentList=$al};$p=saps @sp;if($p){$h=$p.Handle;if(-not $p.WaitForExit($to*1000)){try{$p.Kill()}catch{};$ec=124;$pe='Timeout'}else{$p.WaitForExit();if($null -ne $p.ExitCode){$ec=$p.ExitCode}}}}catch{$ec=-1;$pe=$_.Exception.Message};",
                    "function _mdr($x){try{if(Test-Path $x){[IO.File]::ReadAllText($x,$u).TrimStart([char]0xFEFF)}else{''}}catch{''}};$ot=_mdr $so;$et=_mdr $se;rm $so,$se -Force -EA 0;",
                    "if($ot -match '(?m)^RESULT_JSON:(\\{.*\\})\\s*$'){'RESULT_JSON:'+$matches[1];exit 0};",
                    "$ok=($ec -eq 0);",
                    "if($ok -and $eo){if($eo -match '^/(.+)/([a-z]*)$'){if($ot -notmatch $matches[1]){$ok=$false}}elseif($ot -notmatch [regex]::Escape($eo)){$ok=$false}};",
                    "if($ef){$fv=[bool](Test-Path -LiteralPath $ef);if(-not $fv){$ok=$false}};",
                    "$o=$ot.Trim();$e=$et.Trim();if($fs -eq '1' -and $e){$ok=$false};",
                    "$pt=@();if($o){$pt+=$o};if($e){$pt+=\"[STDERR] $e\"}elseif($pe){$pt+=$pe};$lt=$pt -join \"`n\";if($lt.Length -gt 1500){$lt=$lt.Substring($lt.Length-1500)}",
                    "}catch{$ec=-1;$ok=$false;$lt=$_.Exception.Message};",
                    "$st=if($ok){'installed'}else{'failed'};'RESULT_JSON:'+(@{status=$st;installed=[bool]$ok;exit_code=[int]$ec;app_name=$n;app_version=$n;file_verified=[bool]$fv;log_tail=$lt}|ConvertTo-Json -Compress)"
                ].join('');
            },

            buildLinuxScriptWrapperCommand: function (opts) {
                var fullPath = (opts && opts.fullPath ? String(opts.fullPath) : '').replace(/'/g, "'\\''");
                var runArgs = opts && opts.runArgs ? String(opts.runArgs).trim() : '';
                var expectedOutput = opts && opts.expectedOutput ? String(opts.expectedOutput) : '';
                var expectedFile = (opts && opts.expectedFile ? String(opts.expectedFile) : '').replace(/'/g, "'\\''");
                var failOnStderr = !!(opts && opts.failOnStderr);
                var timeoutSec = Math.max(5, Math.min(parseInt((opts && opts.scriptTimeout) || 120, 10) || 120, 3600));
                var nodeName = (opts && opts.nodeName) ? String(opts.nodeName).replace(/\0/g, '').replace(/'/g, "'\\''") : '';
                var nodeIp = (opts && opts.nodeIp) ? String(opts.nodeIp).replace(/\0/g, '').replace(/'/g, "'\\''") : '';

                var parts = [];
                if (nodeName) parts.push("export MD_NODE_NAME='" + nodeName + "';");
                if (nodeIp) parts.push("export MD_NODE_IP='" + nodeIp + "';");
                parts.push(
                    "md_so=\"/tmp/mdso_$$.log\"; md_se=\"/tmp/mdse_$$.log\";",
                    "chmod +x '" + fullPath + "' 2>/dev/null;",
                    "if command -v timeout >/dev/null 2>&1; then timeout " + timeoutSec + " '" + fullPath + "'" + (runArgs ? (' ' + runArgs) : '') + " >\"$md_so\" 2>\"$md_se\"; else '" + fullPath + "'" + (runArgs ? (' ' + runArgs) : '') + " >\"$md_so\" 2>\"$md_se\"; fi;",
                    "md_ec=$?;",
                    "md_custom=$(grep '^RESULT_JSON:' \"$md_so\" 2>/dev/null | tail -n 1);",
                    "if [ -n \"$md_custom\" ]; then rm -f \"$md_so\" \"$md_se\"; printf '\\n%s\\n' \"$md_custom\"; else",
                    "  md_ok=true; md_st=\"installed\"; md_fv=false;",
                    "  if [ \"$md_ec\" -ne 0 ]; then md_ok=false; md_st=\"failed\"; fi;"
                );

                if (expectedOutput) {
                    var regexMatch = expectedOutput.match(/^\/(.+)\/([a-z]*)$/);
                    if (regexMatch) {
                        var pat = regexMatch[1].replace(/'/g, "'\\''");
                        var flags = (regexMatch[2] || '').indexOf('i') !== -1 ? ' -i' : '';
                        parts.push("  if ! grep -Eq" + flags + " -- '" + pat + "' \"$md_so\" 2>/dev/null; then md_ok=false; md_st=\"failed\"; fi;");
                    } else {
                        var safeEo = expectedOutput.replace(/'/g, "'\\''");
                        parts.push("  if ! grep -Fq -- '" + safeEo + "' \"$md_so\" 2>/dev/null; then md_ok=false; md_st=\"failed\"; fi;");
                    }
                }

                if (expectedFile) {
                    parts.push("  if [ -e '" + expectedFile + "' ]; then md_fv=true; else md_ok=false; md_st=\"failed\"; fi;");
                }

                if (failOnStderr) {
                    parts.push("  if [ -s \"$md_se\" ]; then md_ok=false; md_st=\"failed\"; fi;");
                }

                parts.push(
                    "  md_lt=$( { cat \"$md_so\" 2>/dev/null; if [ -s \"$md_se\" ]; then printf '\\n[STDERR] '; cat \"$md_se\" 2>/dev/null; fi; } | tail -c 1500 | awk 'BEGIN{ORS=\"\"} {gsub(/\\\\/,\"\\\\\\\\\"); gsub(/\"/,\"\\\\\\\"\"); gsub(/\\t/,\"\\\\t\"); gsub(/\\r/,\"\"); if(NR>1) printf \"\\\\n\"; printf \"%s\", $0}' );",
                    "  rm -f \"$md_so\" \"$md_se\";",
                    "  printf '\\nRESULT_JSON:{\"status\":\"%s\",\"installed\":%s,\"exit_code\":%d,\"app_name\":null,\"app_version\":null,\"file_verified\":%s,\"log_tail\":\"%s\"}\\n' \"$md_st\" \"$md_ok\" \"$md_ec\" \"$md_fv\" \"$md_lt\";",
                    "fi"
                );

                return parts.join(' ');
            },

            parseWrapperResultJson: function (stdout) {
                var lines = String(stdout || '').split(/\r?\n/);
                for (var i = lines.length - 1; i >= 0; i--) {
                    var line = lines[i].trim();
                    if (line.indexOf('RESULT_JSON:') === 0) {
                        var jsonPart = line.substring('RESULT_JSON:'.length).trim();
                        try {
                            return JSON.parse(jsonPart);
                        } catch (e) {
                            return null;
                        }
                    }
                }
                return null;
            },

            runAiInstallWrapper: function (job, nodeId, installArgs) {
                var self = this;
                var node = job.nodes[nodeId];
                var target = self.getNativeTarget(job, node);
                var token = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (x) { return x.toString(16).padStart(2, '0'); }).join('');
                var command;

                var isScriptMode = (job.mode === 'script');
                var runAsUser = job.runAsUser ? 1 : 0;
                var wrapperTimeoutMs = isScriptMode ? Math.max(600000, ((job.scriptTimeout || 120) + 30) * 1000) : 600000;

                if (target.isWindows) {
                    var isZip = (job.fileName || '').toLowerCase().endsWith('.zip') || !!job.zipEntryPoint;
                    var script = isScriptMode
                        ? self.buildWindowsScriptWrapperScript({
                            fullPath: target.fullPath,
                            runArgs: installArgs,
                            expectedOutput: job.expectedOutput || '',
                            expectedFile: job.expectedFile || '',
                            failOnStderr: !!job.failOnStderr,
                            scriptTimeout: job.scriptTimeout || 120,
                            nodeName: node.name || '',
                            nodeIp: node.ip || ''
                        })
                        : (isZip
                            ? self.buildWindowsZipWrapperScript({
                                fullPath: target.fullPath,
                                entryPoint: job.zipEntryPoint,
                                runArgs: installArgs,
                                expectedName: job.expectedName || '',
                                expectedVersion: job.expectedVersion || '',
                                expectedFile: job.expectedFile || ''
                            })
                            : self.buildWindowsInstallWrapperScript({
                                fullPath: target.fullPath,
                                runArgs: installArgs,
                                expectedName: job.expectedName || '',
                                expectedVersion: job.expectedVersion || '',
                                expectedFile: job.expectedFile || ''
                            }));
                    command = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + self.encodePowerShellUtf16LE(script);
                } else if (isScriptMode) {
                    command = self.buildLinuxScriptWrapperCommand({
                        fullPath: target.fullPath,
                        runArgs: installArgs,
                        expectedOutput: job.expectedOutput || '',
                        expectedFile: job.expectedFile || '',
                        failOnStderr: !!job.failOnStderr,
                        scriptTimeout: job.scriptTimeout || 120,
                        nodeName: node.name || '',
                        nodeIp: node.ip || ''
                    });
                } else {
                    var quotedPath = "'" + target.fullPath.replace(/'/g, "'\\''") + "'";
                    command = 'chmod +x ' + quotedPath + ' && ' + quotedPath + (installArgs ? ' ' + installArgs : '') + '; md_exit=$?; st="failed"; inst=false; if [ "$md_exit" -eq 0 ]; then st="installed"; inst=true; fi; printf "\\nRESULT_JSON:{\\"status\\":\\"%s\\",\\"installed\\":%s,\\"exit_code\\":%d,\\"app_name\\":null,\\"app_version\\":null,\\"file_verified\\":false,\\"log_tail\\":null}\\n" "$st" "$inst" "$md_exit"';
                }

                return new Promise(function (resolve, reject) {
                    var socket = meshserver.socket;
                    if (!socket || !socket.addEventListener || !socket.removeEventListener) {
                        reject(new Error('Нет канала для ответа агента'));
                        return;
                    }
                    var responseId = 'multideploy-ai-run-' + token;
                    var timer;
                    function finish(error, parsedResult) {
                        clearTimeout(timer);
                        socket.removeEventListener('message', onMessage);
                        if (error) reject(error); else resolve(parsedResult);
                    }
                    function onMessage(event) {
                        var message;
                        try { message = JSON.parse(event.data); } catch (e) { return; }
                        if (message.responseid !== responseId) return;
                        if (message.action === 'runcommands') {
                            if (message.result !== 'OK') finish(new Error('Команда отклонена агентом: ' + (message.result || 'unknown error')));
                            return;
                        }
                        if (message.action !== 'msg' || message.type !== 'runcommands') return;
                        var rawOut = String(message.result || '');
                        var cleanClixml = function (txt) {
                            return String(txt || '')
                                .replace(/#<\s*CLIXML/gi, '')
                                .replace(/<\/?(?:Objs|Obj|TN|TNRef|T|ToString|Props|S|I32|I64|U32|B|DT|PR|AV|AI|PI|PC|SR|SD|Nil|LST|MS)[^>]*>/gi, '')
                                .replace(/_x000[dDaA]_/g, '\n')
                                .replace(/\n{3,}/g, '\n\n')
                                .trim();
                        };
                        var parsed = self.parseWrapperResultJson(rawOut);
                        if (!parsed) {
                            var cleanedFail = cleanClixml(rawOut).replace(/powershell\.exe[^\r\n]*-EncodedCommand\s+[A-Za-z0-9+/=]+/gi, '').trim();
                            finish(null, {
                                status: 'failed',
                                installed: false,
                                exit_code: -1,
                                app_name: null,
                                app_version: null,
                                file_verified: false,
                                log_tail: cleanedFail.slice(-600) || 'Враппер не вернул RESULT_JSON'
                            });
                        } else {
                            if (parsed.log_tail && (parsed.log_tail.indexOf('<Obj') !== -1 || parsed.log_tail.indexOf('CLIXML') !== -1)) {
                                parsed.log_tail = cleanClixml(parsed.log_tail);
                            }
                            if (!parsed.installed) {
                                var cleanedRaw = cleanClixml(rawOut)
                                    .replace(/powershell\.exe[^\r\n]*-EncodedCommand\s+[A-Za-z0-9+/=]+/gi, '')
                                    .replace(/RESULT_JSON:.*$/gm, '')
                                    .trim();
                                if (cleanedRaw) parsed.raw_stdout_tail = cleanedRaw.slice(-500);
                            }
                            finish(null, parsed);
                        }
                    }
                    socket.addEventListener('message', onMessage);
                    timer = setTimeout(function () {
                        finish(null, {
                            status: 'failed',
                            installed: false,
                            exit_code: -1,
                            app_name: null,
                            app_version: null,
                            file_verified: false,
                            log_tail: isScriptMode ? 'Таймаут ожидания завершения скрипта' : 'Таймаут ожидания завершения установщика (10 минут)'
                        });
                    }, wrapperTimeoutMs);
                    try {
                        meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: target.isWindows ? 1 : 3, runAsUser: runAsUser, cmds: command, reply: true, responseid: responseId });
                    } catch (e) {
                        finish(new Error('Не удалось отправить команду: ' + e.message));
                    }
                });
            },

            canAiConfirmInstalled: function (wrapperResult, verdict) {
                if (!wrapperResult || !verdict || verdict.decision !== 'confirm_installed') return false;
                return wrapperResult.exit_code === 0 || wrapperResult.exit_code === 3010 || wrapperResult.exit_code === 1641;
            },

            getNextAlternativeSilentArgs: function (fileName, currentArgs, attempt, verdict, triedArgs, detectedSignature, upgradeMode, exitCode, mode) {
                var lower = (fileName || '').toLowerCase();
                if (mode === 'script' || lower.endsWith('.ps1') || lower.endsWith('.bat') || lower.endsWith('.cmd') || lower.endsWith('.sh')) {
                    return null;
                }
                var tried = Array.isArray(triedArgs) ? triedArgs : [currentArgs];
                if (verdict && verdict.decision === 'stop_fail' && !(upgradeMode && (exitCode === 1638 || verdict.root_cause === 'already_installed'))) return null;
                if (verdict && verdict.decision === 'retry_same_args') return currentArgs;
                if (verdict && typeof verdict.alternative_args === 'string' && verdict.alternative_args.trim()) {
                    var suggested = verdict.alternative_args.trim();
                    if (tried.indexOf(suggested) === -1 && suggested !== currentArgs) return suggested;
                }
                if (upgradeMode && lower.endsWith('.msi') && exitCode === 1638) {
                    var msiReinstall = '/qn REINSTALL=ALL REINSTALLMODE=vomus /norestart';
                    if (tried.indexOf(msiReinstall) === -1) return msiReinstall;
                }
                if (!lower.endsWith('.exe')) return null;
                if (detectedSignature && detectedSignature.args && tried.indexOf(detectedSignature.args) === -1) {
                    return detectedSignature.args;
                }
                var candidates = ['/S', '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '/s', '/quiet /norestart', '-y'];
                for (var i = 0; i < candidates.length; i++) {
                    if (tried.indexOf(candidates[i]) === -1 && candidates[i] !== currentArgs) {
                        return candidates[i];
                    }
                }
                return null;
            },

            verifyAiInstallResult: function (job, node, wrapperResult, currentArgs) {
                var self = this;
                var isScriptMode = (job && job.mode === 'script');
                var shouldWebSearch = (!isScriptMode && wrapperResult.status === 'failed' && !job.webSearchResults);
                var webPromise = shouldWebSearch
                    ? self.sendServerAction('webSearchSilentArgs', { query: job.fileName }).then(function (wr) {
                        if (wr && wr.ok && Array.isArray(wr.results)) job.webSearchResults = wr.results;
                        return job.webSearchResults || [];
                    }).catch(function () { return []; })
                    : Promise.resolve(job.webSearchResults || []);

                function fallbackSummary() {
                    if (isScriptMode) {
                        if (wrapperResult.status === 'installed') {
                            return { summary: 'Скрипт выполнен (код ' + wrapperResult.exit_code + ')' + (wrapperResult.log_tail ? (': ' + wrapperResult.log_tail.slice(-140)) : ''), root_cause: null, decision: null, alternative_args: null, remediation_action: null, recommendation: null };
                        }
                        return { summary: 'Ошибка выполнения скрипта (exit_code=' + wrapperResult.exit_code + ')' + (wrapperResult.log_tail ? (': ' + wrapperResult.log_tail.slice(-180)) : ''), root_cause: 'script_error', decision: 'stop_fail', alternative_args: null, remediation_action: null, recommendation: 'Проверьте текст скрипта, переданные аргументы и вывод stderr в логе узла.' };
                    }
                    if (wrapperResult.status === 'installed') {
                        return { summary: 'Установлено: ' + (wrapperResult.app_name || job.fileName) + (wrapperResult.app_version ? (' v' + wrapperResult.app_version) : '') + ' (код ' + wrapperResult.exit_code + ')', root_cause: null, decision: null, alternative_args: null, remediation_action: null, recommendation: null };
                    }
                    if (wrapperResult.status === 'installed_reboot_required') {
                        return { summary: 'Установлено (требуется перезагрузка, код ' + wrapperResult.exit_code + '): ' + (wrapperResult.app_name || job.fileName), root_cause: null, decision: null, alternative_args: null, remediation_action: null, recommendation: 'Перезагрузите компьютер для завершения установки.' };
                    }
                    if (wrapperResult.status === 'retry_busy') {
                        return { summary: 'Хост занят (код ' + wrapperResult.exit_code + '), требуется ожидание 45 сек и повтор.', root_cause: 'locked_file', decision: 'retry_same_args', alternative_args: null, remediation_action: null, recommendation: null };
                    }
                    return { summary: 'Ошибка установки (exit_code=' + wrapperResult.exit_code + ')' + (wrapperResult.log_tail ? (': ' + wrapperResult.log_tail.slice(-180)) : ''), root_cause: 'unknown', decision: 'retry_new_args', alternative_args: null, remediation_action: null, recommendation: 'Проверьте тип установщика и тихие ключи локально на тестовом ПК.' };
                }

                return webPromise.then(function (webResults) {
                    var systemPrompt = isScriptMode
                        ? [
                            'Ты — опытный системный инженер MeshCentral. На удалённом ПК выполнялся административный скрипт (.ps1/.bat/.cmd/.sh) в режиме "Выполнение скрипта".',
                            'Проанализируй exit_code и вывод stdout/stderr (log_tail) и объясни причину сбоя на русском языке.',
                            'ВАЖНО: НЕ предлагай тихие ключи установки (/S, /VERYSILENT, /qn) и НЕ используй retry_new_args. По умолчанию выбирай decision: "stop_fail" (либо "retry_same_args" с remediation_action, только если мешает заблокированный процесс/служба).',
                            'Отвечай строго в JSON без markdown: {"summary": "диагноз ошибки скрипта на русском", "root_cause": "script_error|permissions|locked_file|timeout|unknown", "decision": "stop_fail|retry_same_args", "alternative_args": null, "remediation_action": null, "recommendation": "конкретный совет администратору"}'
                        ].join(' ')
                        : [
                            'Ты — опытный системный инженер и автономный ИИ-агент развёртывания MeshCentral (для 1С, MSI, EXE, служебных утилит и любого ПО на Windows).',
                            'Правила статусов:',
                            '1) status == "installed": установка выполнена и подтверждена враппером.',
                            '2) status == "installed_reboot_required" (коды 3010, 1641): установка успешна, НЕ перезапускать, требуется перезагрузка.',
                            '3) status == "retry_busy" (коды 1618, 32): ожидание 45-60 сек и повтор с теми же параметрами.',
                            '4) status == "failed": враппер не нашёл новой записи в Uninstall/Services (например, утилита не пишет в Uninstall или это обновление поверх старой версии с той же DisplayVersion), либо произошла реальная ошибка. У тебя ПОЛНАЯ СВОБОДА технического анализа!',
                            'Проанализируй exit_code, имя файла, currentArgs, triedArgs, attemptHistory, upgradeMode, detectedSignature, webSearchResults, log_tail.',
                            'Выбери одно из четырёх решений в поле "decision":',
                            '- "confirm_installed": ТОЛЬКО если exit_code == 0 (или 3010/1641) И в log_tail есть явное прямое подтверждение от самой программы, что установка/обновление/интеграция успешно выполнена (и нет ошибок, exception, Invalid target name, failed). Используй это для утилит без записи в Uninstall или обновлений поверх старой версии!',
                            '- "retry_new_args": если причина именно в неверных тихих ключах (wrong_args), укажи лучшие альтернативные ключи в "alternative_args" (НИКОГДА не повторяй ключи из triedArgs).',
                            '- "retry_same_args": если ключи правильные, но мешает локальное состояние на ПК (например, запущена 1С 1cv8.exe / ragent, занят файл, висит прошлый установщик, не хватает места в Temp, нужно остановить службу) — задай структурированное безопасное действие в "remediation_action": {"type": "kill_processes|stop_service|msi_uninstall_guid|clean_temp", "targets": [...]} и повтори с теми же ключами.',
                            '- Если upgradeMode == true и установщик остановился из-за уже установленной старой версии (код 1638, "already installed", "уже установлена"), НЕ останавливайся! Либо выбери "retry_new_args" с параметрами переустановки (для .msi: "/qn REINSTALL=ALL REINSTALLMODE=vomus /norestart"), либо выбери "retry_same_args" и в "remediation_action" укажи {"type": "msi_uninstall_guid", "targets": ["{GUID}"]}.',
                            '- "stop_fail": если проблема внешняя и повторный запуск на этом ПК бесполезен (например: нет доступа к внешнему устройству/сети/паролю, несовместимая ОС, нехватка прав, битый дистрибутив, либо уже установлена при upgradeMode == false).',
                            'Отвечай строго в JSON без markdown: {"summary": "развёрнутый технический диагноз причины на русском", "root_cause": "wrong_args|locked_file|permissions|prerequisite|antivirus|already_installed|corrupted|timeout|unknown", "decision": "confirm_installed|retry_new_args|retry_same_args|stop_fail", "alternative_args": "альтернативные ключи или null", "remediation_action": {"type": "kill_processes|stop_service|msi_uninstall_guid|clean_temp", "targets": ["..."]} или null, "recommendation": "конкретный совет администратору"}'
                        ].join(' ');
                    var payload = {
                        messages: [
                            {
                                role: 'system',
                                content: systemPrompt
                            },
                            {
                                role: 'user',
                                content: JSON.stringify(isScriptMode ? {
                                    mode: 'script',
                                    targetNode: node.name,
                                    fileName: job.fileName,
                                    currentArgs: currentArgs,
                                    expectedOutput: job.expectedOutput || null,
                                    expectedFile: job.expectedFile || null,
                                    failOnStderr: !!job.failOnStderr,
                                    attempt: node.attempts,
                                    result_json: wrapperResult
                                } : {
                                    targetNode: node.name,
                                    fileName: job.fileName,
                                    currentArgs: currentArgs,
                                    triedArgs: node.triedArgs || [],
                                    attemptHistory: node.attemptHistory || [],
                                    detectedSignature: job.detectedSignature ? (job.detectedSignature.hint + ' (' + job.detectedSignature.args + ')') : null,
                                    webSearchResults: webResults,
                                    expectedName: job.expectedName || null,
                                    expectedVersion: job.expectedVersion || null,
                                    expectedFile: job.expectedFile || null,
                                    upgradeMode: !!job.upgradeMode,
                                    attempt: node.attempts,
                                    result_json: wrapperResult
                                })
                            }
                        ],
                        temperature: 0.25,
                        max_tokens: 900
                    };

                    return self.sendServerAction('aiChat', payload);
                }).then(function (res) {
                    if (res && res.ok && res.data && res.data.choices && res.data.choices[0]) {
                        var text = res.data.choices[0].message.content.trim();
                        text = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
                        try {
                            return JSON.parse(text);
                        } catch (e) {
                            return fallbackSummary();
                        }
                    }
                    return fallbackSummary();
                }).catch(function () {
                    return fallbackSummary();
                });
            },

            cleanRemoteFile: function (job, nodeId) {
                var self = this;
                var node = job.nodes[nodeId];
                var target = self.getNativeTarget(job, node);
                return new Promise(function (resolve) {
                    var cmd = target.isWindows
                        ? 'cmd.exe /c del /f /q "' + target.fullPath.replace(/"/g, '""') + '"'
                        : 'rm -f "' + target.fullPath.replace(/"/g, '\\"') + '"';
                    try {
                        meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: target.isWindows ? 1 : 3, runAsUser: 0, cmds: cmd });
                        self.addAiLog(node, '🧹 Временный файл дистрибутива удален');
                    } catch (e) {}
                    setTimeout(resolve, 1500);
                });
            },

            buildSafeRemediationCommand: function (actionObj, isWindows) {
                if (!actionObj || typeof actionObj !== 'object') {
                    return { ok: false, blocked: true, cmd: null, reason: 'Не задан объект remediation_action' };
                }
                var type = String(actionObj.type || '').trim();
                var rawTargets = Array.isArray(actionObj.targets) ? actionObj.targets : [];
                var nameRegex = /^[A-Za-z0-9._\-]+$/;
                var guidRegex = /^\{[0-9A-Fa-f\-]{36}\}$/;

                if (type === 'clean_temp') {
                    return {
                        ok: true,
                        blocked: false,
                        cmd: isWindows
                            ? 'cmd.exe /c del /f /q "%TEMP%\\md_*.log" "%TEMP%\\mdo_*.log" "%TEMP%\\mde_*.log" 2>nul'
                            : 'rm -f /tmp/md_*.log /tmp/mdo_*.log /tmp/mde_*.log 2>/dev/null || true',
                        description: 'Очистка временных логов MultiDeploy'
                    };
                }

                if (type === 'kill_processes') {
                    var validProcs = [];
                    var badProcs = [];
                    rawTargets.forEach(function (t) {
                        var s = String(t || '').trim();
                        if (s && nameRegex.test(s)) validProcs.push(s);
                        else badProcs.push(s);
                    });
                    if (badProcs.length > 0 || validProcs.length === 0) {
                        return { ok: false, blocked: true, cmd: null, reason: 'Недопустимые имена процессов: ' + (badProcs.join(', ') || 'пустой список') };
                    }
                    return {
                        ok: true,
                        blocked: false,
                        cmd: isWindows
                            ? 'cmd.exe /c taskkill /F ' + validProcs.map(function (p) { return '/IM ' + p; }).join(' ') + ' /T 2>nul'
                            : 'killall -9 ' + validProcs.join(' ') + ' 2>/dev/null || true',
                        description: 'Завершение процессов: ' + validProcs.join(', ')
                    };
                }

                if (type === 'stop_service') {
                    var validSvcs = [];
                    var badSvcs = [];
                    rawTargets.forEach(function (t) {
                        var s = String(t || '').trim();
                        if (s && nameRegex.test(s)) validSvcs.push(s);
                        else badSvcs.push(s);
                    });
                    if (badSvcs.length > 0 || validSvcs.length === 0) {
                        return { ok: false, blocked: true, cmd: null, reason: 'Недопустимые имена служб: ' + (badSvcs.join(', ') || 'пустой список') };
                    }
                    return {
                        ok: true,
                        blocked: false,
                        cmd: isWindows
                            ? 'cmd.exe /c ' + validSvcs.map(function (s) { return 'net stop "' + s + '" /y 2>nul'; }).join(' & ')
                            : 'systemctl stop ' + validSvcs.join(' ') + ' 2>/dev/null || true',
                        description: 'Остановка служб: ' + validSvcs.join(', ')
                    };
                }

                if (type === 'msi_uninstall_guid') {
                    if (!isWindows) {
                        return { ok: false, blocked: true, cmd: null, reason: 'msi_uninstall_guid поддерживается только на Windows' };
                    }
                    var validGuids = [];
                    var badGuids = [];
                    rawTargets.forEach(function (t) {
                        var s = String(t || '').trim();
                        if (s && guidRegex.test(s)) validGuids.push(s);
                        else badGuids.push(s);
                    });
                    if (badGuids.length > 0 || validGuids.length === 0) {
                        return { ok: false, blocked: true, cmd: null, reason: 'Недопустимый GUID: ' + (badGuids.join(', ') || 'пустой список') };
                    }
                    return {
                        ok: true,
                        blocked: false,
                        cmd: 'cmd.exe /c ' + validGuids.map(function (g) { return 'msiexec /x ' + g + ' /qn /norestart'; }).join(' & '),
                        description: 'Удаление MSI по GUID: ' + validGuids.join(', ')
                    };
                }

                return { ok: false, blocked: true, cmd: null, reason: 'Неизвестный тип remediation_action: ' + type };
            },

            applyAiRemediation: function (job, nodeId, verdict) {
                var self = this;
                var node = job.nodes[nodeId];
                var target = self.getNativeTarget(job, node);
                return new Promise(function (resolve) {
                    var cmd = null;
                    if (verdict && verdict.remediation_action) {
                        var built = self.buildSafeRemediationCommand(verdict.remediation_action, target.isWindows);
                        if (!built.ok) {
                            self.addAiLog(node, '🛡️ Заблокировано небезопасное действие исправления: ' + built.reason);
                            return resolve({ ok: false, blocked: true, reason: built.reason });
                        }
                        cmd = built.cmd;
                        self.addAiLog(node, '🛠️ Выполнение безопасного исправления: ' + built.description);
                    } else if (verdict && typeof verdict.remediation_cmd === 'string' && verdict.remediation_cmd.trim()) {
                        self.addAiLog(node, '🛡️ Произвольная строка remediation_cmd заблокирована (требуется структурированный remediation_action).');
                        return resolve({ ok: false, blocked: true, reason: 'raw remediation_cmd blocked' });
                    } else {
                        cmd = target.isWindows
                            ? 'cmd.exe /c taskkill /F /IM msiexec.exe /IM setup.exe /T 2>nul'
                            : 'killall -9 msiexec setup 2>/dev/null || true';
                        self.addAiLog(node, '🛠️ Выполнено принудительное завершение зависших установщиков msiexec/setup');
                    }

                    var socket = (typeof meshserver !== 'undefined' && meshserver) ? meshserver.socket : null;
                    if (!socket || typeof socket.addEventListener !== 'function' || typeof socket.removeEventListener !== 'function') {
                        try {
                            meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: target.isWindows ? 1 : 3, runAsUser: 0, cmds: cmd });
                        } catch (e) {}
                        return resolve({ ok: false, timeout: false, reason: 'no socket listener' });
                    }

                    var token = Array.from(crypto.getRandomValues(new Uint8Array(12)), function (x) { return x.toString(16).padStart(2, '0'); }).join('');
                    var responseId = 'multideploy-ai-rem-' + token;
                    var done = false;
                    var timer;

                    function finish(resObj) {
                        if (done) return;
                        done = true;
                        clearTimeout(timer);
                        socket.removeEventListener('message', onMessage);
                        resolve(resObj);
                    }

                    function onMessage(event) {
                        var message;
                        try { message = JSON.parse(event.data); } catch (e) { return; }
                        if (message.responseid !== responseId) return;
                        if (message.action === 'runcommands') {
                            if (message.result !== 'OK') {
                                finish({ ok: false, blocked: false, reason: message.result || 'rejected' });
                            }
                            return;
                        }
                        if (message.action !== 'msg' || message.type !== 'runcommands') return;
                        finish({ ok: true, blocked: false, responseid: responseId, output: String(message.result || '') });
                    }

                    socket.addEventListener('message', onMessage);
                    timer = setTimeout(function () {
                        self.addAiLog(node, '⚠️ Таймаут ожидания ответа агента на команду исправления (30 сек)');
                        finish({ ok: false, timeout: true, responseid: responseId });
                    }, 30000);

                    try {
                        meshserver.send({
                            action: 'runcommands',
                            nodeids: [nodeId],
                            type: target.isWindows ? 1 : 3,
                            runAsUser: 0,
                            cmds: cmd,
                            reply: true,
                            responseid: responseId
                        });
                    } catch (e) {
                        finish({ ok: false, blocked: false, reason: e.message });
                    }
                });
            },

            generateAiReport: function (job) {
                var self = this;
                var nodesList = [];
                for (var id in job.nodes) nodesList.push(job.nodes[id]);

                var successNodes = nodesList.filter(function (n) { return n.status === 'completed'; });
                var failedNodes = nodesList.filter(function (n) { return n.status === 'failed'; });
                var remediatedNodes = nodesList.filter(function (n) { return n.attempts > 1; });

                var payload = {
                    messages: [
                        {
                            role: 'system',
                            content: 'Ты — ведущий ИИ-инженер MeshCentral в аптечной сети. Составь официальный краткий и структурированный итоговый отчёт развёртывания в формате Markdown на русском языке. Включи: 1. Краткое резюме (всего аптек, успешно, процент успеха). 2. Присвоенный тег MeshCentral. 3. Автономно устранённые сбои (если были повторные попытки). 4. Проблемные узлы с причиной и чёткими рекомендациями. Будь краток и профессионален.'
                        },
                        {
                            role: 'user',
                            content: JSON.stringify({
                                fileName: job.fileName,
                                totalCount: job.totalCount,
                                successCount: successNodes.length,
                                failCount: failedNodes.length,
                                tag: job.tag || 'без тега',
                                successNodes: successNodes.map(function (n) { return { name: n.name, verdict: n.aiVerdict ? n.aiVerdict.summary : 'Успешно' }; }),
                                failedNodes: failedNodes.map(function (n) { return { name: n.name, error: n.error, root_cause: n.aiVerdict ? n.aiVerdict.root_cause : null, recommendation: n.aiVerdict ? n.aiVerdict.recommendation : null, verdict: n.aiVerdict ? n.aiVerdict.summary : '' }; }),
                                remediatedNodes: remediatedNodes.map(function (n) { return { name: n.name, attempts: n.attempts }; })
                            })
                        }
                    ],
                    temperature: 0.2
                };

                self.sendServerAction('aiChat', payload)
                .then(function (res) {
                    if (res.ok && res.data && res.data.choices && res.data.choices[0]) {
                        job.aiReport = res.data.choices[0].message.content.trim();
                        self.storeNativeHistory(job);
                        self.updateMonitorUI(job);
                    }
                })
                .catch(function (e) {
                    job.aiReport = '### Итоговый отчет развёртывания\n- **Всего аптек:** ' + job.totalCount + '\n- **Успешно:** ' + successNodes.length + '\n- **С ошибками:** ' + failedNodes.length + '\n- **Тег MeshCentral:** ' + (job.tag || 'не задан');
                    self.updateMonitorUI(job);
                });
            },

            escapeHtml: function (str) {
                return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            },

            toggleAiNodeLog: function (encodedNodeId) {
                var nodeId = encodedNodeId;
                try { nodeId = decodeURIComponent(encodedNodeId); } catch (e) {}
                var nextState = (this.activeLogNodeId !== nodeId);
                this.activeLogNodeId = nextState ? nodeId : null;
                this.expandedLogs = {};
                if (nextState) this.expandedLogs[nodeId] = true;
                if (this.nativeJob) this.updateMonitorUI(this.nativeJob);
                if (this.activeLogNodeId) {
                    var viewer = document.getElementById('md-ai-log-viewer');
                    if (viewer && typeof viewer.scrollIntoView === 'function') {
                        viewer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    }
                }
            },

            toggleAiVerdict: function (encodedNodeId) {
                var nodeId = encodedNodeId;
                try { nodeId = decodeURIComponent(encodedNodeId); } catch (e) {}
                this.expandedVerdicts[nodeId] = !this.expandedVerdicts[nodeId];
                var job = this.lastMonitorJob || this.nativeJob;
                if (job) this.updateMonitorUI(job);
            },

            copyAiReportToClipboard: function () {
                var el = document.getElementById('md-ai-report-text');
                if (!el) return;
                var text = el.innerText || el.textContent;
                navigator.clipboard.writeText(text).then(function () {
                    alert('📋 Итоговый отчёт скопирован в буфер обмена!');
                }).catch(function () {
                    alert('Не удалось скопировать текст в буфер');
                });
            },

            matchesMonitorFilter: function (nodeState, filter) {
                var f = filter || this.monitorFilter || 'all';
                if (f === 'all') return true;
                if (f === 'completed') return nodeState.status === 'completed';
                if (f === 'failed') return nodeState.status === 'failed';
                if (f === 'progress') return nodeState.status !== 'completed' && nodeState.status !== 'failed' && nodeState.status !== 'skipped';
                return true;
            },

            setMonitorFilter: function (filter) {
                var next = filter || 'all';
                if (next !== 'all' && this.monitorFilter === next) {
                    next = 'all';
                }
                this.monitorFilter = next;
                var job = this.lastMonitorJob || this.nativeJob;
                if (job) {
                    this.updateMonitorUI(job);
                }
            },

            buildExportLogText: function (job, category) {
                if (!job || !job.nodes) return '';
                var filter = (category === 'completed' || category === 'failed') ? category : 'all';
                var titleMap = {
                    completed: 'УСПЕШНО ЗАВЕРШЕННЫЕ',
                    failed: 'ЗАВЕРШИВШИЕСЯ С ОШИБКОЙ',
                    all: 'ВСЕ УЗЛЫ'
                };
                var lines = [];
                lines.push('================================================================');
                lines.push('MultiDeploy — Выгрузка логов (' + titleMap[filter] + ')');
                lines.push('Файл: ' + (job.fileName || '—'));
                lines.push('Назначение: ' + (job.destPath || 'По умолчанию'));
                if (job.tag) lines.push('Тег MeshCentral: ' + job.tag);
                lines.push('Дата выгрузки: ' + new Date().toLocaleString());
                lines.push('================================================================');
                lines.push('');

                var matched = 0;
                for (var nodeId in job.nodes) {
                    var n = job.nodes[nodeId];
                    if (!this.matchesMonitorFilter(n, filter)) continue;
                    matched++;
                    lines.push('----------------------------------------------------------------');
                    lines.push('Компьютер: ' + (n.name || nodeId));
                    lines.push('NodeID: ' + nodeId + (n.ip ? (' | IP: ' + n.ip) : ''));
                    lines.push('Статус: ' + (n.status || '—') + ' | Попытка: ' + (n.attempts || 1));
                    if (n.stageText) lines.push('Этап: ' + n.stageText);
                    if (n.error) lines.push('Ошибка: ' + n.error);
                    if (n.exitCode !== null && n.exitCode !== undefined) lines.push('Код выхода: ' + n.exitCode);
                    if (n.tagAdded) lines.push('Тег: добавлен (' + (job.tag || '') + ')');
                    if (n.rebootRequired) lines.push('Перезагрузка: требуется');
                    if (n.aiVerdict && n.aiVerdict.summary) {
                        lines.push('ИИ-Заключение: ' + n.aiVerdict.summary + (n.aiVerdict.confidence !== undefined ? (' (уверенность: ' + n.aiVerdict.confidence + '%)') : ''));
                    }
                    if (Array.isArray(n.log) && n.log.length > 0) {
                        lines.push('Подробный журнал:');
                        for (var i = 0; i < n.log.length; i++) {
                            lines.push('  ' + n.log[i]);
                        }
                    } else {
                        lines.push('Подробный журнал: (пусто)');
                    }
                    lines.push('');
                }

                if (matched === 0) {
                    lines.push('Нет компьютеров в выбранной категории.');
                } else {
                    lines.push('================================================================');
                    lines.push('Итого компьютеров в выгрузке: ' + matched);
                }
                return lines.join('\r\n');
            },

            exportMonitorLogs: function (category) {
                var job = this.lastMonitorJob || this.nativeJob;
                if (!job || !job.nodes) {
                    alert('Нет данных о задаче для выгрузки.');
                    return;
                }
                var count = 0;
                for (var nid in job.nodes) {
                    if (this.matchesMonitorFilter(job.nodes[nid], category)) count++;
                }
                if (count === 0) {
                    alert(category === 'completed' ? 'Нет успешно завершённых компьютеров для выгрузки.' : 'Нет компьютеров с ошибками для выгрузки.');
                    return;
                }
                var content = this.buildExportLogText(job, category);
                var safeBase = String(job.fileName || 'deploy').replace(/[^a-zA-Z0-9._-]+/g, '_');
                var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
                var suffix = category === 'completed' ? 'success' : (category === 'failed' ? 'failed' : 'all');
                var downloadName = 'multideploy_' + safeBase + '_' + suffix + '_' + stamp + '.log';

                var blob = new Blob(['\uFEFF' + content], { type: 'text/plain;charset=utf-8' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = downloadName;
                document.body.appendChild(a);
                a.click();
                setTimeout(function () {
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                }, 100);
            },

            escapeCsvField: function (val) {
                var s = String(val === undefined || val === null ? '' : val);
                if (s.indexOf(';') !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1) {
                    return '"' + s.replace(/"/g, '""') + '"';
                }
                return s;
            },

            buildExportCsvText: function (job) {
                var self = this;
                var lines = ['Компьютер;IP;Статус;Код выхода;Вывод скрипта;Тег;Попыток'];
                if (job && job.nodes) {
                    for (var nid in job.nodes) {
                        var n = job.nodes[nid];
                        var output = (n.scriptOutput !== undefined && n.scriptOutput !== null && n.scriptOutput !== '')
                            ? n.scriptOutput
                            : ((n.wrapperResult && n.wrapperResult.log_tail) ? n.wrapperResult.log_tail : (n.error || (n.aiVerdict && n.aiVerdict.summary) || ''));
                        var exitCode = (n.exitCode !== undefined && n.exitCode !== null)
                            ? n.exitCode
                            : ((n.wrapperResult && n.wrapperResult.exit_code !== undefined && n.wrapperResult.exit_code !== null) ? n.wrapperResult.exit_code : '');
                        var tagVal = (n.tagAdded && job.tag) ? job.tag : '';
                        var row = [
                            self.escapeCsvField(n.name || nid),
                            self.escapeCsvField(n.ip || ''),
                            self.escapeCsvField(n.status || ''),
                            self.escapeCsvField(exitCode),
                            self.escapeCsvField(output),
                            self.escapeCsvField(tagVal),
                            self.escapeCsvField(n.attempts || 1)
                        ];
                        lines.push(row.join(';'));
                    }
                }
                return '\uFEFF' + lines.join('\r\n');
            },

            exportMonitorCsv: function () {
                var job = this.lastMonitorJob || this.nativeJob;
                if (!job || !job.nodes) {
                    alert('Нет данных о задаче для выгрузки.');
                    return;
                }
                var csvContent = this.buildExportCsvText(job);
                var safeBase = String(job.fileName || 'deploy').replace(/[^a-zA-Z0-9._-]+/g, '_');
                var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
                var downloadName = 'multideploy_' + safeBase + '_' + stamp + '.csv';

                var blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = downloadName;
                document.body.appendChild(a);
                a.click();
                setTimeout(function () {
                    document.body.removeChild(a);
                    URL.revokeObjectURL(url);
                }, 100);
            },

            renderNewTab: function () {
                var self = this;
                var body = document.getElementById('md-content-body');
                var footer = document.getElementById('md-footer-controls');

                var meshOptions = '<option value="all">-- Все группы (Все компьютеры) --</option>';
                self.meshes.forEach(function (m) {
                    meshOptions += '<option value="' + m._id + '">' + m.name + '</option>';
                });

                body.innerHTML = `
                    <div class="md-card">
                        <div class="md-section-title">1. Выбор целевых компьютеров</div>
                        <div class="md-filter-row" style="flex-wrap: wrap;">
                            <select id="md-mesh-filter" class="md-select" style="flex: 1; min-width: 150px;" onchange="window.MultiDeployPlugin.filterNodes()">
                                ${meshOptions}
                            </select>
                            <select id="md-tag-filter" class="md-select" style="flex: 1; min-width: 165px;" onchange="window.MultiDeployPlugin.filterNodes()">
                                ${self.buildTagFilterOptions()}
                            </select>
                            <input type="text" id="md-search-filter" class="md-input" placeholder="Поиск по имени, IP или тегу..." style="flex: 1.3; min-width: 180px;" oninput="window.MultiDeployPlugin.filterNodes()" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.selectAllOnline()">Только в сети</button>
                            <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.toggleSelectAll()">Все</button>
                            <button class="md-btn md-btn-secondary" title="Обновить список компьютеров" onclick="window.MultiDeployPlugin.loadNodes(function(){ window.MultiDeployPlugin.filterNodes(); })">🔄</button>
                        </div>
                        <div class="md-nodes-table-wrap">
                            <table class="md-table">
                                <thead>
                                    <tr>
                                        <th style="width: 30px;"><input type="checkbox" id="md-select-all-cb" onchange="window.MultiDeployPlugin.onMasterCheckbox(this.checked)"></th>
                                        <th>Компьютер</th>
                                        <th>ОС</th>
                                        <th>IP адрес</th>
                                        <th>Статус</th>
                                    </tr>
                                </thead>
                                <tbody id="md-nodes-tbody">
                                    <!-- Rendered by filterNodes() -->
                                </tbody>
                            </table>
                        </div>
                        <div style="margin-top: 8px; font-size: 12px; color: #94a3b8;" id="md-selected-count-msg">
                            Выбрано: 0 компьютеров
                        </div>
                    </div>

                    <div class="md-card">
                        <div class="md-section-title">2. Выбор файла для отправки</div>
                        <div class="md-dropzone" id="md-dropzone" onclick="document.getElementById('md-file-input').click()">
                            <input type="file" id="md-file-input" style="display: none;" multiple onchange="window.MultiDeployPlugin.handleFileSelect(this.files)">
                            <div id="md-file-info">
                                <div style="font-size: 24px; margin-bottom: 6px;">📁</div>
                                <div style="font-weight: 500;">Нажмите или перетащите файл сюда</div>
                                <div style="font-size: 12px; color: #64748b; margin-top: 4px;">Любые файлы: .exe, .msi, .bat, .ps1, .sh, .zip, .cfg и др.</div>
                            </div>
                        </div>
                    </div>

                    <div class="md-card">
                        <div class="md-section-title">3. Параметры назначения и выполнения</div>
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px;">
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Папка назначения на клиенте:</label>
                                <input type="text" id="md-dest-path" class="md-input" style="width: 95%;" placeholder="Например: C:\\Dahua или /opt/files" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Аргументы запуска (если запуск включен):</label>
                                <input type="text" id="md-run-args" class="md-input" style="width: 95%;" placeholder="Например: /quiet /norestart или --silent" onclick="event.stopPropagation(); this.focus();" onkeydown="event.stopPropagation();" onkeypress="event.stopPropagation();" onkeyup="event.stopPropagation();">
                            </div>
                            <div>
                                <label style="font-size: 12px; color: #94a3b8; display: block; margin-bottom: 4px;">Параллельных передач:</label>
                                <select id="md-concurrency" class="md-select" style="width: 100%;"><option value="1">1</option><option value="2">2</option><option value="3" selected>3</option><option value="5">5</option><option value="10">10</option></select>
                            </div>
                        </div>
                        <div style="display: flex; gap: 20px; font-size: 13px;">
                            <label style="cursor: pointer; display: flex; align-items: center; gap: 6px;">
                                <input type="checkbox" id="md-overwrite-cb" checked> Перезаписывать существующий файл
                            </label>
                            <label style="cursor: pointer; display: flex; align-items: center; gap: 6px;">
                                <input type="checkbox" id="md-run-after-cb"> Запустить файл после успешной загрузки
                            </label>
                        </div>
                    </div>
                `;

                footer.innerHTML = `
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.closeModal()">Отмена</button>
                    <button class="md-btn md-btn-success" id="md-start-btn" onclick="window.MultiDeployPlugin.startDeployment()">
                        🚀 Начать отправку
                    </button>
                `;

                self.setupDragAndDrop();
                self.filterNodes();
            },

            setupDragAndDrop: function () {
                var self = this;
                var dropzone = document.getElementById('md-dropzone');
                if (!dropzone) return;

                ['dragenter', 'dragover'].forEach(function (evt) {
                    dropzone.addEventListener(evt, function (e) {
                        e.preventDefault();
                        e.stopPropagation();
                        dropzone.classList.add('dragover');
                    });
                });

                ['dragleave', 'drop'].forEach(function (evt) {
                    dropzone.addEventListener(evt, function (e) {
                        e.preventDefault();
                        e.stopPropagation();
                        dropzone.classList.remove('dragover');
                    });
                });

                dropzone.addEventListener('drop', function (e) {
                    var dt = e.dataTransfer;
                    if (dt && dt.files && dt.files.length) {
                        if (self.currentTab === 'ai') self.handleAiFileSelect(dt.files);
                        else self.handleFileSelect(dt.files);
                    }
                });
            },

            handleFileSelect: function (files) {
                var self = this;
                if (!files || !files[0]) return;
                var selectedFiles = Array.prototype.slice.call(files);
                var file = selectedFiles[0];

                var infoEl = document.getElementById('md-file-info');
                // Keep the file in the browser. It will be sent directly to every
                // selected MeshCentral agent using its built-in file channel.
                self.uploadedFile = {
                    file: file,
                    fileName: file.name,
                    fileSize: file.size
                };
                self.uploadedFiles = selectedFiles;
                infoEl.innerHTML = `
                    <div style="font-size: 20px; color: #34d399; margin-bottom: 4px;">✅ Файл готов к отправке</div>
                    <div style="font-weight: 600; font-size: 14px;">${selectedFiles.length === 1 ? file.name : ('Выбрано файлов: ' + selectedFiles.length)}</div>
                    <div style="font-size: 12px; color: #94a3b8; margin-top: 2px;">${selectedFiles.length === 1 ? ('Размер: ' + self.formatBytes(file.size) + '.') : 'Файлы будут отправлены по очереди на каждый выбранный компьютер.'} Передача начнётся после выбора компьютеров.</div>
                `;
                return;

                infoEl.innerHTML = `
                    <div style="font-size: 20px; color: #38bdf8; margin-bottom: 4px;">⏳ Загрузка на сервер MeshCentral...</div>
                    <div style="font-size: 13px;">${file.name} (${self.formatBytes(file.size)})</div>
                    <div class="md-progress-bar-bg" style="margin-top: 10px;">
                        <div class="md-progress-bar-fill" id="md-upload-fill" style="width: 0%;"></div>
                    </div>
                `;

                var chunkSize = 2 * 1024 * 1024;
                var totalChunks = Math.ceil(file.size / chunkSize) || 1;
                var currentChunk = 0;
                var fileId = 'file_' + Date.now();

                function uploadNextChunk() {
                    var start = currentChunk * chunkSize;
                    var end = Math.min(start + chunkSize, file.size);
                    var reader = new FileReader();

                    reader.onload = function (e) {
                        var base64Data = e.target.result.split(',')[1] || '';
                        fetch('/plugin/multideploy/api/upload', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                fileId: fileId,
                                chunkIndex: currentChunk,
                                totalChunks: totalChunks,
                                chunkData: base64Data
                            })
                        })
                        .then(function (r) {
                            if (!r.ok) throw new Error('Сервер вернул HTTP ' + r.status);
                            return r.json();
                        })
                        .then(function (res) {
                            if (!res || !res.ok) throw new Error((res && res.error) || 'Сервер не подтвердил загрузку');
                            currentChunk++;
                            var pct = Math.round((currentChunk / totalChunks) * 100);
                            var fill = document.getElementById('md-upload-fill');
                            if (fill) fill.style.width = pct + '%';

                            if (currentChunk < totalChunks) {
                                uploadNextChunk();
                            } else {
                                self.uploadedFile = {
                                    fileId: fileId,
                                    fileName: file.name,
                                    fileSize: file.size,
                                    sha256: res.sha256
                                };
                                infoEl.innerHTML = `
                                    <div style="font-size: 20px; color: #34d399; margin-bottom: 4px;">✅ Файл готов к отправке</div>
                                    <div style="font-weight: 600; font-size: 14px;">${file.name}</div>
                                    <div style="font-size: 12px; color: #94a3b8; margin-top: 2px;">
                                        Размер: ${self.formatBytes(file.size)} | SHA256: ${res.sha256 ? res.sha256.substring(0, 16) + '...' : ''}
                                    </div>
                                `;
                            }
                        })
                        .catch(function (err) {
                            infoEl.innerHTML = '<div style="color: #f87171;">Ошибка загрузки файла на сервер: ' + err.message + '</div>';
                        });
                    };

                    var slice = file.slice(start, end);
                    reader.readAsDataURL(slice);
                }

                uploadNextChunk();
            },

            getAvailableTags: function () {
                var tagSet = {};
                this.nodes.forEach(function (n) {
                    if (Array.isArray(n.tags)) {
                        n.tags.forEach(function (t) {
                            var clean = String(t || '').trim();
                            if (clean) tagSet[clean] = true;
                        });
                    }
                });
                return Object.keys(tagSet).sort(function (a, b) {
                    return a.localeCompare(b, 'ru', { sensitivity: 'base' });
                });
            },

            buildTagFilterOptions: function (selectedVal) {
                var self = this;
                var sel = selectedVal || 'all';
                var tags = self.getAvailableTags();
                function opt(val, label) {
                    return '<option value="' + self.escapeHtml(val) + '"' + (sel === val ? ' selected' : '') + '>' + self.escapeHtml(label) + '</option>';
                }
                var html = opt('all', '🏷️ Все теги')
                    + opt('__has_any__', '🏷️ Есть любой тег')
                    + opt('__no_tags__', '🚫 Без тегов');
                if (tags.length > 0) {
                    html += '<optgroup label="Есть тег">';
                    tags.forEach(function (t) { html += opt('has:' + t, '✅ Есть: ' + t); });
                    html += '</optgroup><optgroup label="Нет тега">';
                    tags.forEach(function (t) { html += opt('no:' + t, '🚫 Нет: ' + t); });
                    html += '</optgroup>';
                }
                return html;
            },

            populateTagFilter: function () {
                var el = document.getElementById('md-tag-filter');
                if (!el) return;
                var prev = el.value || 'all';
                el.innerHTML = this.buildTagFilterOptions(prev);
            },

            nodeMatchesFilters: function (n, meshFilter, tagFilter, searchFilter) {
                if (meshFilter && meshFilter !== 'all' && n.meshid !== meshFilter) return false;
                var tags = Array.isArray(n.tags) ? n.tags : [];
                if (tagFilter && tagFilter !== 'all') {
                    if (tagFilter === '__has_any__') {
                        if (tags.length === 0) return false;
                    } else if (tagFilter === '__no_tags__') {
                        if (tags.length > 0) return false;
                    } else if (tagFilter.indexOf('has:') === 0) {
                        var wantTag = tagFilter.slice(4);
                        if (tags.indexOf(wantTag) === -1) return false;
                    } else if (tagFilter.indexOf('no:') === 0) {
                        var excludeTag = tagFilter.slice(3);
                        if (tags.indexOf(excludeTag) !== -1) return false;
                    }
                }
                if (searchFilter) {
                    var q = String(searchFilter).toLowerCase();
                    var text = ((n.name || '') + ' ' + (n.ip || '') + ' ' + (n.os || '') + ' ' + tags.join(' ')).toLowerCase();
                    if (text.indexOf(q) === -1) return false;
                }
                return true;
            },

            getActiveNodeFilters: function () {
                return {
                    meshFilter: document.getElementById('md-mesh-filter') ? document.getElementById('md-mesh-filter').value : 'all',
                    tagFilter: document.getElementById('md-tag-filter') ? document.getElementById('md-tag-filter').value : 'all',
                    searchFilter: document.getElementById('md-search-filter') ? document.getElementById('md-search-filter').value.toLowerCase() : ''
                };
            },

            filterNodes: function () {
                var self = this;
                var f = self.getActiveNodeFilters();
                var tbody = document.getElementById('md-nodes-tbody');
                if (!tbody) return;

                var html = '';
                var visibleCount = 0;

                self.nodes.forEach(function (n) {
                    if (!self.nodeMatchesFilters(n, f.meshFilter, f.tagFilter, f.searchFilter)) return;

                    visibleCount++;
                    var checked = self.selectedNodes[n._id] ? 'checked' : '';
                    var statusBadge = n.online 
                        ? '<span class="md-badge md-badge-online">В сети</span>' 
                        : '<span class="md-badge md-badge-offline">Не в сети</span>';

                    var osIcon = '💻';
                    var osLow = (n.os || '').toLowerCase();
                    if (osLow.indexOf('win') !== -1) osIcon = '🪟';
                    else if (osLow.indexOf('linux') !== -1 || osLow.indexOf('ubuntu') !== -1) osIcon = '🐧';
                    else if (osLow.indexOf('mac') !== -1) osIcon = '🍎';

                    var tagsHtml = '';
                    if (Array.isArray(n.tags) && n.tags.length > 0) {
                        tagsHtml = '<div style="margin-top: 3px; display: flex; flex-wrap: wrap; gap: 4px;">' +
                            n.tags.map(function (t) {
                                return '<span class="md-badge md-badge-tagged" style="font-size: 10px; padding: 1px 6px;">🏷️ ' + self.escapeHtml(t) + '</span>';
                            }).join('') +
                            '</div>';
                    }

                    html += `
                        <tr>
                            <td><input type="checkbox" ${checked} onchange="window.MultiDeployPlugin.toggleNode('${n._id}', this.checked)"></td>
                            <td><strong>${osIcon} ${self.escapeHtml(n.name)}</strong>${tagsHtml}</td>
                            <td style="color: #94a3b8;">${self.escapeHtml(n.osdesc || n.os)}</td>
                            <td style="color: #94a3b8; font-family: monospace;">${self.escapeHtml(n.ip || '—')}</td>
                            <td>${statusBadge}</td>
                        </tr>
                    `;
                });

                if (visibleCount === 0) {
                    var emptyMessage = self.nodeLoadError || 'Компьютеры не найдены (нажмите 🔄 для обновления)';
                    html = '<tr><td colspan="5" style="text-align: center; color: #64748b; padding: 20px;">' + emptyMessage + '</td></tr>';
                }

                tbody.innerHTML = html;
                self.updateSelectedCount();
            },

            toggleNode: function (nodeId, isChecked) {
                if (isChecked) this.selectedNodes[nodeId] = true;
                else delete this.selectedNodes[nodeId];
                this.updateSelectedCount();
            },

            onMasterCheckbox: function (checked) {
                var self = this;
                var f = self.getActiveNodeFilters();
                self.nodes.forEach(function (n) {
                    if (!self.nodeMatchesFilters(n, f.meshFilter, f.tagFilter, f.searchFilter)) return;
                    if (checked) self.selectedNodes[n._id] = true;
                    else delete self.selectedNodes[n._id];
                });
                self.filterNodes();
            },

            selectAllOnline: function () {
                var self = this;
                var f = self.getActiveNodeFilters();
                self.selectedNodes = {};
                self.nodes.forEach(function (n) {
                    if (n.online && self.nodeMatchesFilters(n, f.meshFilter, f.tagFilter, f.searchFilter)) {
                        self.selectedNodes[n._id] = true;
                    }
                });
                self.filterNodes();
            },

            toggleSelectAll: function () {
                var self = this;
                var allSelected = (Object.keys(self.selectedNodes).length === self.nodes.length);
                self.selectedNodes = {};
                if (!allSelected) {
                    self.nodes.forEach(function (n) { self.selectedNodes[n._id] = true; });
                }
                self.filterNodes();
            },

            updateSelectedCount: function () {
                var count = Object.keys(this.selectedNodes).length;
                var el = document.getElementById('md-selected-count-msg');
                if (el) el.innerText = 'Выбрано: ' + count + ' из ' + this.nodes.length + ' компьютеров';
            },

            startDeployment: function () {
                var self = this;
                var targetIds = Object.keys(self.selectedNodes);

                if (targetIds.length === 0) {
                    alert('Пожалуйста, выберите хотя бы один компьютер.');
                    return;
                }
                if (!self.uploadedFile) {
                    alert('Пожалуйста, выберите файл для отправки.');
                    return;
                }

                var destPath = document.getElementById('md-dest-path').value;
                var runAfter = document.getElementById('md-run-after-cb').checked;
                var runArgs = document.getElementById('md-run-args').value;
                var overwrite = document.getElementById('md-overwrite-cb').checked;
                var concurrency = parseInt(document.getElementById('md-concurrency').value) || 1;

                return self.startNativeJob(targetIds, destPath, runAfter, runArgs, overwrite, concurrency);

                var nodeNames = {};
                var nodeOS = {};
                self.nodes.forEach(function (n) {
                    nodeNames[n._id] = n.name;
                    nodeOS[n._id] = n.os;
                });

                var payload = {
                    fileId: self.uploadedFile.fileId,
                    fileName: self.uploadedFile.fileName,
                    fileSize: self.uploadedFile.fileSize,
                    destPath: destPath,
                    runAfter: runAfter,
                    runArgs: runArgs,
                    overwrite: overwrite,
                    targets: targetIds,
                    nodeNames: nodeNames,
                    nodeOS: nodeOS
                };

                var startBtn = document.getElementById('md-start-btn');
                if (startBtn) {
                    startBtn.disabled = true;
                    startBtn.innerText = 'Запуск задания...';
                }

                fetch('/plugin/multideploy/api/deploy', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                })
                .then(function (r) { return r.json(); })
                .then(function (res) {
                    if (res.ok) {
                        self.activeJobId = res.jobId;
                        self.switchTab('monitor');
                    } else {
                        alert('Ошибка запуска: ' + (res.error || 'Неизвестная ошибка'));
                        if (startBtn) {
                            startBtn.disabled = false;
                            startBtn.innerText = '🚀 Начать отправку';
                        }
                    }
                })
                .catch(function (e) {
                    alert('Сетевая ошибка: ' + e.message);
                    if (startBtn) {
                        startBtn.disabled = false;
                        startBtn.innerText = '🚀 Начать отправку';
                    }
                });
            },

            startNativeJob: function (targetIds, destPath, runAfter, runArgs, overwrite, concurrency) {
                var self = this;
                var job = {
                    jobId: 'native_' + Date.now(),
                    startTime: Date.now(),
                    files: self.uploadedFiles || [self.uploadedFile.file],
                    fileIndex: 0,
                    file: (self.uploadedFiles || [self.uploadedFile.file])[0],
                    fileName: (self.uploadedFiles || [self.uploadedFile.file])[0].name,
                    fileSize: (self.uploadedFiles || [self.uploadedFile.file])[0].size,
                    destPath: destPath,
                    runAfter: runAfter,
                    runArgs: runArgs,
                    overwrite: overwrite,
                    maxConcurrent: Math.max(1, Math.min(concurrency, 10)),
                    activeTransfers: 0,
                    totalCount: targetIds.length,
                    status: 'in_progress',
                    cancelled: false,
                    nodes: {}
                };
                self.nodes.forEach(function (node) {
                    if (targetIds.indexOf(node._id) >= 0) {
                        job.nodes[node._id] = { nodeId: node._id, name: node.name || node._id, os: node.os || '', osdesc: node.osdesc || '', status: 'queued', progress: 0, bytesTransferred: 0, speed: 0, error: null, exitCode: null };
                    }
                });
                self.nativeJob = job;
                self.activeJobId = job.jobId;
                self.switchTab('monitor');
                self.startNativeDeployment(job);
            },

            startNativeDeployment: function (job) {
                var self = this;
                function schedule() {
                    if (job.cancelled) {
                        for (var cancelledId in job.nodes) {
                            if (job.nodes[cancelledId].status === 'queued' || job.nodes[cancelledId].status === 'downloading') {
                                job.nodes[cancelledId].status = 'failed';
                                job.nodes[cancelledId].error = 'Отменено пользователем';
                            }
                        }
                        job.status = 'cancelled';
                        self.storeNativeHistory(job);
                        self.updateMonitorUI(job);
                        return;
                    }
                    while (job.activeTransfers < job.maxConcurrent) {
                        var nodeId = null;
                        for (var id in job.nodes) { if (job.nodes[id].status === 'queued') { nodeId = id; break; } }
                        if (!nodeId) break;
                        (function (currentNodeId) {
                            var node = job.nodes[currentNodeId];
                            node.status = 'downloading';
                            job.activeTransfers++;
                            self.sendNativeFile(job, currentNodeId).then(function () {
                                node.progress = 100;
                                node.bytesTransferred = job.fileSize;
                                if (job.runAfter) {
                                    node.status = 'running';
                                    self.updateMonitorUI(job);
                                    return self.runNativeFile(job, currentNodeId).then(function (exitCode) {
                                        node.exitCode = exitCode;
                                        if (exitCode !== 0) throw new Error('\u041a\u043e\u0434 \u0432\u044b\u0445\u043e\u0434\u0430: ' + exitCode);
                                    });
                                }
                            }).then(function () {
                                node.status = 'completed';
                            }).catch(function (error) {
                                node.status = 'failed';
                                node.error = error.message || String(error);
                            }).then(function () {
                                job.activeTransfers--;
                                self.updateMonitorUI(job);
                                schedule();
                            });
                        })(nodeId);
                    }
                    var hasQueued = false;
                    for (var pendingId in job.nodes) { if (job.nodes[pendingId].status === 'queued') { hasQueued = true; break; } }
                    if (!hasQueued && job.activeTransfers === 0) {
                        if (job.fileIndex + 1 < job.files.length) {
                            job.fileIndex++;
                            job.file = job.files[job.fileIndex];
                            job.fileName = job.file.name;
                            job.fileSize = job.file.size;
                            for (var nextNodeId in job.nodes) {
                                var nextNode = job.nodes[nextNodeId];
                                nextNode.status = 'queued'; nextNode.progress = 0; nextNode.bytesTransferred = 0; nextNode.speed = 0; nextNode.error = null; nextNode.exitCode = null;
                            }
                            setTimeout(schedule, 0);
                        } else {
                            job.status = 'completed';
                            self.storeNativeHistory(job);
                        }
                    }
                    self.updateMonitorUI(job);
                }
                schedule();
            },

            getNativeTarget: function (job, node) {
                var platform = ((node.os || '') + ' ' + (node.osdesc || '')).toLowerCase();
                var isWindows = platform.indexOf('win') !== -1 || platform.indexOf('виндов') !== -1 || platform.indexOf('майкрософт') !== -1;
                var directory = (job.destPath || '').trim();
                if (!directory) directory = isWindows ? 'C:\\Temp' : '/tmp';
                // The destination control represents a folder, never a filename.
                // Convert Windows separators for the MeshCentral file protocol, then
                // append the original selected filename for every batch item.
                if (isWindows) directory = directory.replace(/\\/g, '/');
                if (isWindows && /^[A-Za-z]:\/?$/.test(directory)) directory = directory.substring(0, 2) + '/';
                else if (directory !== '/') directory = directory.replace(/[\\/]+$/, '');
                var fullPath = directory + (directory.endsWith('/') ? '' : '/') + job.fileName;
                return { directory: directory, name: job.fileName, fullPath: fullPath, isWindows: isWindows };
            },

            sendNativeFile: function (job, nodeId) {
                var self = this;
                var node = job.nodes[nodeId];
                var target = self.getNativeTarget(job, node);
                return new Promise(function (resolve, reject) {
                    if (typeof CreateAgentRedirect !== 'function' || typeof CreateRemoteFiles !== 'function') {
                        reject(new Error('Встроенный файловый канал MeshCentral недоступен в этом интерфейсе'));
                        return;
                    }
                    var redirect, offset = 0, complete = false, settled = false, readerBusy = false, directoryResponse = null;
                        var connectionTimer = setTimeout(function () { finish(new Error('Таймаут подключения к файловому каналу')); }, 30000);
                        var activityTimer = null;
                        function touch() {
                            if (activityTimer) clearTimeout(activityTimer);
                            activityTimer = setTimeout(function () { finish(new Error('Таймаут передачи: агент не подтвердил данные в течение 2 минут')); }, 120000);
                        }
                        function finish(error) {
                            if (settled) return;
                            settled = true;
                            clearTimeout(connectionTimer);
                            if (activityTimer) clearTimeout(activityTimer);
                            delete self.nativeTransfers[nodeId];
                            try { if (redirect) redirect.Stop(); } catch (e) {}
                            if (error) reject(error); else resolve();
                        }
                        function sendText(message) { redirect.sendText(JSON.stringify(message)); }
                        function ensureDirectoryOverFileChannel(done) {
                            var directory = target.directory;
                            var current = target.isWindows ? directory.substring(0, 3) : '/';
                            var remainder = target.isWindows ? directory.substring(3) : directory.substring(1);
                            var parts = remainder.split('/').filter(function (part) { return part.length > 0; });
                            var index = 0;
                            function nextDirectory() {
                                if (index >= parts.length) { done(); return; }
                                sendText({ action: 'ls', reqid: 77, path: current });
                            }
                            directoryResponse = function (message) {
                                if (!message) return false;
                                if (message.reqid !== 77) return false;
                                if (!Array.isArray(message.dir)) { finish(new Error('Агент не может открыть папку ' + current)); return true; }
                                var part = parts[index];
                                var exists = message.dir.some(function (entry) { return entry.n === part && entry.t === 2; });
                                if (exists) {
                                    current += (current.endsWith('/') ? '' : '/') + part;
                                    index++;
                                    nextDirectory();
                                } else {
                                    var newDirectory = current + (current.endsWith('/') ? '' : '/') + part;
                                    sendText({ action: 'mkdir', reqid: 77, path: newDirectory });
                                    setTimeout(function () {
                                        current = newDirectory;
                                        index++;
                                        nextDirectory();
                                    }, 350);
                                }
                                return true;
                            };
                            nextDirectory();
                        }
                        function sendNext() {
                            if (settled || readerBusy) return;
                            if (offset >= job.fileSize) {
                                if (!complete) { complete = true; sendText({ action: 'uploaddone', reqid: 1 }); }
                                return;
                            }
                            readerBusy = true;
                            var end = Math.min(offset + 65536, job.fileSize);
                            var reader = new FileReader();
                            reader.onerror = function () { finish(new Error('Не удалось прочитать выбранный файл')); };
                            reader.onload = function () {
                                readerBusy = false;
                                var bytes = new Uint8Array(reader.result);
                                if (bytes.length && (bytes[0] === 0 || bytes[0] === 123)) {
                                    var framed = new Uint8Array(bytes.length + 1);
                                    framed.set(bytes, 1);
                                    redirect.send(framed);
                                } else { redirect.send(bytes); }
                                touch();
                                offset = end;
                                node.bytesTransferred = offset;
                                node.progress = Math.round((offset / job.fileSize) * 100);
                                self.updateMonitorUI(job);
                            };
                            reader.readAsArrayBuffer(job.file.slice(offset, end));
                        }
                        function onMessage(data) {
                            var message = data;
                            try { if (typeof data === 'string') message = JSON.parse(data); } catch (e) { return; }
                            if (directoryResponse && directoryResponse(message)) return;
                            if (!message || parseInt(message.reqid) !== 1) return;
                            touch();
                            if (message.action === 'uploadstart' || message.action === 'uploadack') sendNext();
                            else if (message.action === 'uploaddone') finish();
                            else if (message.action === 'uploaderror') finish(new Error('Агент не смог записать файл в ' + target.directory));
                        }
                        var filesProtocol = CreateRemoteFiles(onMessage);
                        redirect = CreateAgentRedirect(meshserver, filesProtocol, serverPublicNamePort, authCookie, authRelayCookie, domainUrl);
                        self.nativeTransfers[nodeId] = redirect;
                        redirect.onStateChanged = function (x, state) {
                            if (state === 3) {
                                clearTimeout(connectionTimer);
                                touch();
                                ensureDirectoryOverFileChannel(function () {
                                    directoryResponse = null;
                                    function beginUpload() {
                                        sendText({ action: 'upload', reqid: 1, path: target.directory, name: target.name, size: job.fileSize });
                                    }
                                    if (job.overwrite) {
                                        // The native agent upload protocol has no overwrite flag.
                                        // Remove only the target filename first, then create it anew.
                                        sendText({ action: 'rm', reqid: 78, path: target.directory, delfiles: [target.name], rec: false });
                                        setTimeout(beginUpload, 300);
                                    } else {
                                        beginUpload();
                                    }
                                });
                            }
                            else if (state === 0 && offset > 0) finish(new Error('Файловый канал был отключён'));
                        };
                        try { redirect.Start(nodeId); } catch (e) { finish(e); }
                });
            },

            ensureNativeDirectory: function (nodeId, target) {
                return new Promise(function (resolve) {
                    // The folder command is idempotent. This matters for batches:
                    // subsequent files must not fail because the folder exists.
                    var command = target.isWindows
                        ? 'cmd.exe /d /s /c "if not exist \"' + target.directory.replace(/"/g, '""') + '\" mkdir \"' + target.directory.replace(/"/g, '""') + '\""'
                        : "mkdir -p '" + target.directory.replace(/'/g, "'\\''") + "'";
                    try { meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: 3, runAsUser: 0, cmds: command }); } catch (e) {}
                    setTimeout(resolve, 4000);
                });
            },

            runNativeFile: function (job, nodeId) {
                var target = this.getNativeTarget(job, job.nodes[nodeId]);
                var token = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (x) { return x.toString(16).padStart(2, '0'); }).join('');
                var marker = 'MULTIDEPLOY_RESULT_' + token + '_';
                var runAsUser = job.runAsUser ? 1 : 0;
                var command;
                if (target.isWindows) {
                    var lowerPath = target.fullPath.toLowerCase();
                    var safePath = target.fullPath.replace(/'/g, "''");
                    var safeArgs = (job.runArgs || '').replace(/'/g, "''");
                    var script;
                    if (lowerPath.endsWith('.ps1')) {
                        script = "try { $f='" + safePath + "'; $a='" + safeArgs + "'; $al = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"' + $f + '\"' + $(if($a){' '+$a}else{''}); $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $al -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop; Write-Output ('" + marker + "' + $p.ExitCode) } catch { Write-Output '" + marker + "ERROR' }";
                    } else if (lowerPath.endsWith('.bat') || lowerPath.endsWith('.cmd')) {
                        script = "try { $f='" + safePath + "'; $a='" + safeArgs + "'; $al = '/d /s /c \"\"' + $f + '\"' + $(if($a){' '+$a}else{''}) + '\"'; $p = Start-Process -FilePath 'cmd.exe' -ArgumentList $al -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop; Write-Output ('" + marker + "' + $p.ExitCode) } catch { Write-Output '" + marker + "ERROR' }";
                    } else {
                        script = "try { $p = Start-Process -FilePath '" + safePath + "'";
                        if (job.runArgs) script += " -ArgumentList '" + safeArgs + "'";
                        script += " -Wait -PassThru -ErrorAction Stop; Write-Output ('" + marker + "' + $p.ExitCode) } catch { Write-Output '" + marker + "ERROR' }";
                    }
                    var bytes = '';
                    for (var i = 0; i < script.length; i++) {
                        var code = script.charCodeAt(i);
                        bytes += String.fromCharCode(code & 255, code >>> 8);
                    }
                    command = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + btoa(bytes);
                } else {
                    var quotedPath = "'" + target.fullPath.replace(/'/g, "'\\''") + "'";
                    command = 'chmod +x ' + quotedPath + ' && ' + quotedPath + (job.runArgs ? ' ' + job.runArgs : '') + '; md_exit=$?; printf "\\n' + marker + '%s\\n" "$md_exit"';
                }
                return new Promise(function (resolve, reject) {
                    var socket = meshserver.socket;
                    if (!socket || !socket.addEventListener || !socket.removeEventListener) {
                        reject(new Error('\u041d\u0435\u0442 \u043a\u0430\u043d\u0430\u043b\u0430 \u0434\u043b\u044f \u043e\u0442\u0432\u0435\u0442\u0430 \u0430\u0433\u0435\u043d\u0442\u0430'));
                        return;
                    }
                    var responseId = 'multideploy-run-' + token;
                    var timer;
                    function finish(error, exitCode) {
                        clearTimeout(timer);
                        socket.removeEventListener('message', onMessage);
                        if (error) reject(error); else resolve(exitCode);
                    }
                    function onMessage(event) {
                        var message;
                        try { message = JSON.parse(event.data); } catch (e) { return; }
                        if (message.responseid !== responseId) return;
                        if (message.action === 'runcommands') {
                            if (message.result !== 'OK') finish(new Error('\u041a\u043e\u043c\u0430\u043d\u0434\u0430 \u043e\u0442\u043a\u043b\u043e\u043d\u0435\u043d\u0430: ' + (message.result || 'unknown error')));
                            return;
                        }
                        if (message.action !== 'msg' || message.type !== 'runcommands') return;
                        var result = String(message.result || '');
                        var match = result.match(new RegExp(marker + '(-?\\d+|ERROR)(?:\\s|$)'));
                        if (!match) finish(new Error('\u0410\u0433\u0435\u043d\u0442 \u043d\u0435 \u0432\u0435\u0440\u043d\u0443\u043b \u0440\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442 \u0437\u0430\u043f\u0443\u0441\u043a\u0430'));
                        else if (match[1] === 'ERROR') finish(new Error('\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u0437\u0430\u043f\u0443\u0441\u0442\u0438\u0442\u044c \u0444\u0430\u0439\u043b \u043d\u0430 \u0443\u0434\u0430\u043b\u0451\u043d\u043d\u043e\u043c \u043a\u043e\u043c\u043f\u044c\u044e\u0442\u0435\u0440\u0435'));
                        else finish(null, Number(match[1]));
                    }
                    socket.addEventListener('message', onMessage);
                    timer = setTimeout(function () { finish(new Error('\u0420\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442 \u043d\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u0435\u043d: \u0430\u0433\u0435\u043d\u0442 \u043d\u0435 \u043e\u0442\u0432\u0435\u0442\u0438\u043b \u0437\u0430 10 \u043c\u0438\u043d\u0443\u0442')); }, 600000);
                    try {
                        meshserver.send({ action: 'runcommands', nodeids: [nodeId], type: target.isWindows ? 1 : 3, runAsUser: runAsUser, cmds: command, reply: true, responseid: responseId });
                    } catch (e) { finish(new Error('\u041d\u0435 \u0443\u0434\u0430\u043b\u043e\u0441\u044c \u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c \u043a\u043e\u043c\u0430\u043d\u0434\u0443: ' + e.message)); }
                });
            },

            renderMonitorTab: function () {
                var self = this;
                var body = document.getElementById('md-content-body');
                var footer = document.getElementById('md-footer-controls');

                if (!self.activeJobId) {
                    body.innerHTML = `
                        <div style="text-align: center; padding: 40px; color: #64748b;">
                            <div style="font-size: 32px; margin-bottom: 8px;">📡</div>
                            <div>Нет активного задания отправки</div>
                            <button class="md-btn md-btn-secondary" style="margin-top: 12px;" onclick="window.MultiDeployPlugin.switchTab('new')">
                                Создать новую отправку
                            </button>
                        </div>
                    `;
                    footer.innerHTML = '';
                    return;
                }

                self.monitorFilter = 'all';

                body.innerHTML = `
                    <div class="md-card">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
                            <div>
                                <div style="font-size: 16px; font-weight: 600;" id="md-job-filename">—</div>
                                <div style="font-size: 12px; color: #94a3b8;" id="md-job-meta">—</div>
                            </div>
                            <div id="md-job-status-pill"></div>
                        </div>
                        <div class="md-progress-bar-bg" style="height: 12px; margin-bottom: 12px;">
                            <div class="md-progress-bar-fill" id="md-overall-progress" style="width: 0%;"></div>
                        </div>
                        <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; text-align: center;">
                            <div class="md-stat-card md-stat-active" id="md-filter-all" data-filter="all" title="Показать все компьютеры" onclick="window.MultiDeployPlugin.setMonitorFilter('all')">
                                <div style="font-size: 11px; color: #94a3b8;">ВСЕГО</div>
                                <div style="font-size: 18px; font-weight: 700;" id="md-stat-total">0</div>
                            </div>
                            <div class="md-stat-card" id="md-filter-progress" data-filter="progress" title="Показать только компьютеры в процессе" onclick="window.MultiDeployPlugin.setMonitorFilter('progress')">
                                <div style="font-size: 11px; color: #60a5fa;">В ПРОЦЕССЕ</div>
                                <div style="font-size: 18px; font-weight: 700; color: #60a5fa;" id="md-stat-progress">0</div>
                            </div>
                            <div class="md-stat-card" id="md-filter-completed" data-filter="completed" title="Показать только успешные" onclick="window.MultiDeployPlugin.setMonitorFilter('completed')">
                                <div style="font-size: 11px; color: #34d399;">УСПЕШНО</div>
                                <div style="font-size: 18px; font-weight: 700; color: #34d399;" id="md-stat-success">0</div>
                            </div>
                            <div class="md-stat-card" id="md-filter-failed" data-filter="failed" title="Показать только с ошибками" onclick="window.MultiDeployPlugin.setMonitorFilter('failed')">
                                <div style="font-size: 11px; color: #f87171;">ОШИБКИ</div>
                                <div style="font-size: 18px; font-weight: 700; color: #f87171;" id="md-stat-failed">0</div>
                            </div>
                        </div>
                    </div>

                    <div class="md-card">
                        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 8px;">
                            <div style="display: flex; align-items: center; gap: 10px;">
                                <div class="md-section-title" style="margin-bottom: 0;">Состояние по компьютерам в реальном времени</div>
                                <span id="md-monitor-filter-info" style="font-size: 12px; color: #38bdf8;"></span>
                            </div>
                            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                                <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.exportMonitorCsv()" title="Выгрузить таблицу результатов в CSV (Excel)">
                                    📊 Выгрузить результаты в CSV (Excel)
                                </button>
                                <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.exportMonitorLogs('completed')" title="Скачать лог всех успешно завершившихся компьютеров">
                                    📥 Лог успешных
                                </button>
                                <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.exportMonitorLogs('failed')" title="Скачать лог всех компьютеров с ошибками для анализа">
                                    📥 Лог ошибок
                                </button>
                            </div>
                        </div>
                        <div class="md-nodes-table-wrap" style="max-height: 280px;">
                            <table class="md-table">
                                <thead>
                                    <tr id="md-monitor-th-row">
                                        <th>Компьютер</th>
                                        <th style="width: 150px;">Статус</th>
                                        <th>Прогресс передачи</th>
                                        <th style="width: 140px;">Скорость / Этап</th>
                                        <th>Результат / Заключение ИИ</th>
                                        <th style="width: 80px;">Лог</th>
                                    </tr>
                                </thead>
                                <tbody id="md-monitor-tbody">
                                    <!-- Rendered dynamically -->
                                </tbody>
                            </table>
                        </div>
                        <div id="md-ai-log-viewer"></div>
                        <div id="md-ai-report-container"></div>
                    </div>
                `;

                footer.innerHTML = `
                    <button class="md-btn md-btn-danger" id="md-cancel-btn" onclick="window.MultiDeployPlugin.cancelCurrentJob()">
                        ⏹️ Отменить
                    </button>
                    <button class="md-btn md-btn-ai" id="md-resume-canary-btn" onclick="window.MultiDeployPlugin.resumeCanaryJob()" style="display: none;">
                        ▶️ Продолжить раскатку (Canary)
                    </button>
                    <button class="md-btn md-btn-secondary" id="md-retry-btn" onclick="window.MultiDeployPlugin.retryFailedCurrentJob()" style="display: none;">
                        🔁 Повторить неудачные
                    </button>
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.switchTab('ai')">
                        🤖 Новая отправка ИИ
                    </button>
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.switchTab('new')">
                        📁 Обычная отправка
                    </button>
                `;

                self.startMonitoring();
            },

            startMonitoring: function () {
                var self = this;
                if (self.pollTimer) clearInterval(self.pollTimer);
                if (self.nativeJob && self.nativeJob.jobId === self.activeJobId) {
                    self.updateMonitorUI(self.nativeJob);
                    return;
                }

                function poll() {
                    if (!self.activeJobId || self.currentTab !== 'monitor') return;
                    fetch('/plugin/multideploy/api/job/' + self.activeJobId)
                        .then(function (r) { return r.json(); })
                        .then(function (job) {
                            self.updateMonitorUI(job);
                        })
                        .catch(function (e) {
                            console.error('Job poll error:', e);
                        });
                }

                poll();
                self.pollTimer = setInterval(poll, 1200);
            },

            updateMonitorUI: function (job) {
                var self = this;
                self.lastMonitorJob = job;
                var fnEl = document.getElementById('md-job-filename');
                if (!fnEl) return;

                fnEl.innerText = (job.isAiAgent ? '🤖 ' : '') + (job.fileName || 'Файл');
                var metaEl = document.getElementById('md-job-meta');
                if (metaEl) {
                    var metaText = 'Размер: ' + self.formatBytes(job.fileSize) + ' | Назначение: ' + (job.destPath || 'По умолчанию');
                    if (job.isAiAgent) {
                        metaText += ' | Тег: ' + (job.tag || 'без тега') + ' | Самоисправление: ' + (job.selfHeal ? ('до ' + job.maxRetries + ' повт.') : 'выкл');
                    }
                    metaEl.innerText = metaText;
                }

                var successCount = 0;
                var failCount = 0;
                var inProgCount = 0;
                var totalBytesTarget = job.fileSize * job.totalCount;
                var totalBytesDone = 0;

                var thCols = document.getElementById('md-monitor-th-row');
                if (thCols) {
                    if (job.isAiAgent) {
                        thCols.innerHTML = `
                            <th>Аптека / Компьютер</th>
                            <th style="width: 170px;">Этап / Статус</th>
                            <th style="width: 160px;">Прогресс</th>
                            <th style="width: 120px;">Попытка</th>
                            <th>ИИ-Заключение / Результат</th>
                            <th style="width: 90px;">Действия</th>
                        `;
                    } else {
                        thCols.innerHTML = `
                            <th>Компьютер</th>
                            <th style="width: 140px;">Статус</th>
                            <th>Прогресс передачи</th>
                            <th style="width: 90px;">Скорость</th>
                            <th colspan="2">Результат / Ошибка</th>
                        `;
                    }
                }

                var tbody = document.getElementById('md-monitor-tbody');
                var rowsHtml = '';

                for (var nodeId in job.nodes) {
                    var n = job.nodes[nodeId];
                    totalBytesDone += (n.bytesTransferred || 0);

                    if (job.isAiAgent) {
                        var badge = '';
                        if (n.status === 'completed') {
                            successCount++;
                            badge = '<span class="md-badge md-badge-completed">✅ Успешно</span>';
                            if (n.rebootRequired) badge += ' <span class="md-badge md-badge-queued">🔄 Перезагрузка</span>';
                            if (n.tagAdded) badge += ' <span class="md-badge md-badge-tagged">🏷️ ' + self.escapeHtml(job.tag || 'Тег') + '</span>';
                        } else if (n.status === 'remediating') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-remediating">🛠️ Исправление (' + n.attempts + ')</span>';
                        } else if (n.status === 'verifying') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-verifying">🤖 ИИ-Анализ</span>';
                        } else if (n.status === 'probing') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-verifying">🔍 Телеметрия</span>';
                        } else if (n.status === 'running') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-running">⚙️ Установка</span>';
                        } else if (n.status === 'uploading') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-downloading">📥 Загрузка (' + (n.progress || 0) + '%)</span>';
                        } else if (n.status === 'failed') {
                            failCount++;
                            badge = '<span class="md-badge md-badge-failed">❌ Сбой</span>';
                        } else if (n.status === 'skipped') {
                            badge = '<span class="md-badge md-badge-queued" style="background: #334155; color: #cbd5e1;">⏸️ Пропущен</span>';
                        } else {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-queued">⏳ В очереди</span>';
                        }

                        if (!self.matchesMonitorFilter(n)) continue;

                        var rawSummary = (job.mode === 'script' && n.scriptOutput)
                            ? String(n.scriptOutput)
                            : ((n.aiVerdict && n.aiVerdict.summary)
                                ? String(n.aiVerdict.summary)
                                : (n.error ? String(n.error) : String(n.stageText || n.status || '')));
                        var isErrSummary = (n.status === 'failed') || (!(n.aiVerdict && n.aiVerdict.summary) && !!n.error);
                        var isVerdictExpanded = !!self.expandedVerdicts[nodeId];
                        var shortLimit = 95;
                        var encodedNid = encodeURIComponent(nodeId);
                        var stageOrVerdict = '';
                        if (rawSummary.length > shortLimit) {
                            var displayTxt = isVerdictExpanded ? rawSummary : (rawSummary.slice(0, shortLimit).trim() + '…');
                            var toggleLabel = isVerdictExpanded ? 'Свернуть' : 'Подробнее';
                            stageOrVerdict = '<span style="' + (isErrSummary ? 'color: #f87171;' : '') + '">' + self.escapeHtml(displayTxt) + '</span> ' +
                                '<button type="button" class="md-link-btn" onclick="window.MultiDeployPlugin.toggleAiVerdict(\'' + encodedNid + '\')">' + toggleLabel + '</button>';
                        } else {
                            stageOrVerdict = '<span style="' + (isErrSummary ? 'color: #f87171;' : '') + '">' + self.escapeHtml(rawSummary) + '</span>';
                        }

                        var isLogExpanded = (self.activeLogNodeId === nodeId) || !!self.expandedLogs[nodeId];
                        var logCount = (n.log && n.log.length) || 0;
                        var logBtnText = isLogExpanded ? '🔽 Скрыть лог' : ('📜 Лог (' + logCount + ')');

                        rowsHtml += `
                            <tr>
                                <td><strong>${self.escapeHtml(n.name || nodeId)}</strong><div style="font-size: 11px; color: #64748b;">${self.escapeHtml(n.ip || '')}</div></td>
                                <td>${badge}</td>
                                <td>
                                    <div class="md-progress-bar-bg">
                                        <div class="md-progress-bar-fill" style="width: ${n.progress || 0}%;"></div>
                                    </div>
                                    <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">
                                        ${self.escapeHtml(n.stageText || '')}
                                    </div>
                                </td>
                                <td style="font-size: 12px; color: #94a3b8;">Попытка ${n.attempts || 1} из ${Math.min(3, (job.maxRetries || 2) + 1)}</td>
                                <td style="font-size: 12px; color: #cbd5e1;">${stageOrVerdict}</td>
                                <td>
                                    <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 4px 8px;" onclick="window.MultiDeployPlugin.toggleAiNodeLog('${encodedNid}')">
                                        ${logBtnText}
                                    </button>
                                </td>
                            </tr>
                        `;
                    } else {
                        var badge = '';
                        if (n.status === 'completed') {
                            successCount++;
                            badge = '<span class="md-badge md-badge-completed">✅ Завершено</span>';
                        } else if (n.status === 'running') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-downloading">\u23f3 \u0412\u044b\u043f\u043e\u043b\u043d\u0435\u043d\u0438\u0435</span>';
                        } else if (n.status === 'downloading') {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-downloading">🚀 Загрузка (' + (n.progress || 0) + '%)</span>';
                        } else if (n.status === 'failed') {
                            failCount++;
                            badge = '<span class="md-badge md-badge-failed">❌ Ошибка</span>';
                        } else {
                            inProgCount++;
                            badge = '<span class="md-badge md-badge-queued">⏳ В очереди</span>';
                        }

                        if (!self.matchesMonitorFilter(n)) continue;

                        var speedText = n.speed ? (self.formatBytes(n.speed) + '/с') : '—';
                        var errorOrResult = n.error ? ('<span style="color: #f87171;">' + n.error + '</span>') : (n.exitCode !== null ? ('Код выхода: ' + n.exitCode) : '—');

                        rowsHtml += `
                            <tr>
                                <td><strong>${n.name || nodeId}</strong></td>
                                <td>${badge}</td>
                                <td>
                                    <div class="md-progress-bar-bg">
                                        <div class="md-progress-bar-fill" style="width: ${n.progress || 0}%;"></div>
                                    </div>
                                    <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">
                                        ${self.formatBytes(n.bytesTransferred || 0)} / ${self.formatBytes(job.fileSize)} (${n.progress || 0}%)
                                    </div>
                                </td>
                                <td style="color: #94a3b8;">${speedText}</td>
                                <td colspan="2" style="font-size: 12px;">${errorOrResult}</td>
                            </tr>
                        `;
                    }
                }

                if (tbody) {
                    tbody.innerHTML = rowsHtml || '<tr><td colspan="6" style="text-align: center; color: #94a3b8; padding: 16px;">Нет компьютеров в выбранной категории</td></tr>';
                }

                var activeFilter = self.monitorFilter || 'all';
                ['all', 'progress', 'completed', 'failed'].forEach(function (key) {
                    var card = document.getElementById('md-filter-' + key);
                    if (card) {
                        if (key === activeFilter) card.classList.add('md-stat-active');
                        else card.classList.remove('md-stat-active');
                    }
                });
                var filterInfoEl = document.getElementById('md-monitor-filter-info');
                if (filterInfoEl) {
                    if (activeFilter === 'all') {
                        filterInfoEl.innerHTML = '';
                    } else {
                        var fLabels = { progress: 'В процессе', completed: 'Успешно', failed: 'Ошибки' };
                        filterInfoEl.innerHTML = 'Фильтр: <strong>' + (fLabels[activeFilter] || activeFilter) + '</strong> <button type="button" class="md-link-btn" onclick="window.MultiDeployPlugin.setMonitorFilter(\'all\')">Сбросить</button>';
                    }
                }

                var overallPct = totalBytesTarget > 0 ? Math.round((totalBytesDone / totalBytesTarget) * 100) : 0;
                if (successCount === job.totalCount) overallPct = 100;

                var overallProgress = document.getElementById('md-overall-progress');
                if (overallProgress) overallProgress.style.width = overallPct + '%';

                document.getElementById('md-stat-total').innerText = job.totalCount;
                document.getElementById('md-stat-progress').innerText = inProgCount;
                document.getElementById('md-stat-success').innerText = successCount;
                document.getElementById('md-stat-failed').innerText = failCount;

                var retryBtn = document.getElementById('md-retry-btn');
                var cancelBtn = document.getElementById('md-cancel-btn');
                var resumeCanaryBtn = document.getElementById('md-resume-canary-btn');

                if (resumeCanaryBtn) resumeCanaryBtn.style.display = (job.status === 'paused_canary') ? 'inline-block' : 'none';
                if (failCount > 0 && retryBtn) retryBtn.style.display = 'inline-block';
                if (inProgCount === 0 && job.status !== 'paused_canary' && cancelBtn) cancelBtn.style.display = 'none';

                var activeCounter = document.getElementById('md-active-counter');
                if (activeCounter) activeCounter.innerText = inProgCount;

                // Render dedicated AI Log Viewer panel below the table
                var logViewer = document.getElementById('md-ai-log-viewer');
                if (logViewer) {
                    var activeLogNode = self.activeLogNodeId && job.nodes[self.activeLogNodeId];
                    if (job.isAiAgent && activeLogNode) {
                        var logText = (activeLogNode.log && activeLogNode.log.length > 0)
                            ? activeLogNode.log.map(function (l) { return self.escapeHtml(l); }).join('\n')
                            : 'Лог пока пуст...';
                        logViewer.innerHTML = `
                            <div style="margin-top: 12px; background: #090d16; border: 1px solid #38bdf8; border-radius: 8px; padding: 12px;">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                                    <span style="font-size: 13px; font-weight: 600; color: #38bdf8;">📜 Подробный лог ИИ-Агента: ${self.escapeHtml(activeLogNode.name || self.activeLogNodeId)}</span>
                                    <button class="md-btn md-btn-secondary" style="font-size: 11px; padding: 2px 8px;" onclick="window.MultiDeployPlugin.toggleAiNodeLog('${encodeURIComponent(self.activeLogNodeId)}')">✕ Закрыть</button>
                                </div>
                                <div class="md-ai-log" style="max-height: 200px;">${logText}</div>
                            </div>
                        `;
                    } else {
                        logViewer.innerHTML = '';
                    }
                }

                // Render AI Report Card if available
                var reportContainer = document.getElementById('md-ai-report-container');
                if (job.isAiAgent && reportContainer) {
                    if (job.aiReport) {
                        reportContainer.innerHTML = `
                            <div class="md-ai-report-box">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                                    <h3 style="margin: 0; color: #38bdf8; font-size: 15px;">📋 Итоговый отчёт ИИ-Агента развёртывания</h3>
                                    <button class="md-btn md-btn-secondary" style="font-size: 12px; padding: 4px 10px;" onclick="window.MultiDeployPlugin.copyAiReportToClipboard()">
                                        📋 Скопировать отчёт
                                    </button>
                                </div>
                                <div id="md-ai-report-text" style="white-space: pre-wrap; font-family: -apple-system, sans-serif; font-size: 13px; line-height: 1.5; color: #f1f5f9;">${job.aiReport}</div>
                            </div>
                        `;
                    } else if (inProgCount === 0 && !job.aiReport) {
                        reportContainer.innerHTML = `
                            <div class="md-ai-report-box" style="text-align: center; color: #94a3b8; font-size: 13px;">
                                ⏳ ИИ-Агент формирует итоговый аналитический отчёт по всем узлам...
                            </div>
                        `;
                    }
                }

                var retryBtn = document.getElementById('md-retry-btn');
                var cancelBtn = document.getElementById('md-cancel-btn');
                var resumeCanaryBtn = document.getElementById('md-resume-canary-btn');

                if (resumeCanaryBtn) resumeCanaryBtn.style.display = (job.status === 'paused_canary') ? 'inline-block' : 'none';
                if (failCount > 0 && retryBtn) retryBtn.style.display = 'inline-block';
                if (inProgCount === 0 && job.status !== 'paused_canary' && cancelBtn) cancelBtn.style.display = 'none';

                var activeCounter = document.getElementById('md-active-counter');
                if (activeCounter) activeCounter.innerText = inProgCount;
            },

            cancelCurrentJob: function () {
                var self = this;
                if (!self.activeJobId) return;
                if (!confirm('Отменить отправку на оставшиеся компьютеры?')) return;
                if (self.nativeJob && self.nativeJob.jobId === self.activeJobId) {
                    self.nativeJob.cancelled = true;
                    for (var nodeId in self.nativeTransfers) {
                        try { self.nativeTransfers[nodeId].Stop(); } catch (e) {}
                    }
                    self.nativeTransfers = {};
                    return;
                }
                fetch('/plugin/multideploy/api/cancel/' + self.activeJobId, { method: 'POST' })
                    .then(function () { self.startMonitoring(); });
            },

            retryFailedCurrentJob: function () {
                var self = this;
                if (!self.activeJobId) return;
                if (self.nativeJob && self.nativeJob.jobId === self.activeJobId) {
                    var hasFailed = false;
                    for (var nodeId in self.nativeJob.nodes) {
                        var node = self.nativeJob.nodes[nodeId];
                        if (node.status === 'failed') {
                            node.status = 'queued';
                            node.error = null;
                            if (self.nativeJob.isAiAgent) {
                                node.attempts = 1;
                                node.stageText = 'В очереди (повтор)';
                                if (!node.fileDelivered) {
                                    node.progress = 0;
                                    node.bytesTransferred = 0;
                                }
                            } else {
                                node.progress = 0;
                                node.bytesTransferred = 0;
                            }
                            hasFailed = true;
                        }
                    }
                    if (hasFailed) {
                        self.nativeJob.cancelled = false;
                        self.nativeJob.status = 'in_progress';
                        if (self.nativeJob.isAiAgent) {
                            self.startAiDeploymentExecution(self.nativeJob);
                        } else {
                            self.startNativeDeployment(self.nativeJob);
                        }
                    }
                    return;
                }
                fetch('/plugin/multideploy/api/retry/' + self.activeJobId, { method: 'POST' })
                    .then(function () { self.startMonitoring(); });
            },

            getNativeHistory: function () {
                try { return JSON.parse(localStorage.getItem('multideploy-native-history') || '[]'); } catch (e) { return []; }
            },

            storeNativeHistory: function (job) {
                var successful = 0, failed = 0;
                for (var nodeId in job.nodes) {
                    if (job.nodes[nodeId].status === 'completed') successful++;
                    else failed++;
                }
                var entry = {
                    jobId: job.jobId,
                    isAiAgent: !!job.isAiAgent,
                    startTime: job.startTime || Date.now(),
                    endTime: Date.now(),
                    fileName: job.files && job.files.length > 1 ? (job.files.length + ' файлов') : job.fileName,
                    fileNames: job.files ? job.files.map(function (file) { return file.name; }) : [job.fileName],
                    fileSize: job.fileSize,
                    totalCount: job.totalCount,
                    successCount: successful,
                    failCount: failed,
                    status: failed === 0 ? 'completed' : (successful === 0 ? 'failed' : 'partial'),
                    destPath: job.destPath,
                    tag: job.tag || '',
                    selfHeal: !!job.selfHeal,
                    maxRetries: job.maxRetries || 2,
                    autoClean: !!job.autoClean,
                    aiReport: job.aiReport || null,
                    nodes: JSON.parse(JSON.stringify(job.nodes))
                };
                var history = this.getNativeHistory();
                var idx = -1;
                for (var i = 0; i < history.length; i++) {
                    if (history[i].jobId === job.jobId) { idx = i; break; }
                }
                if (idx >= 0) history[idx] = entry;
                else history.unshift(entry);
                job.historyStored = true;
                localStorage.setItem('multideploy-native-history', JSON.stringify(history.slice(0, 100)));
            },

            renderHistoryTab: function () {
                var self = this;
                var body = document.getElementById('md-content-body');
                var footer = document.getElementById('md-footer-controls');

                body.innerHTML = `
                    <div class="md-card">
                        <div class="md-section-title">История предыдущих отправок</div>
                        <div class="md-nodes-table-wrap" style="max-height: 380px;">
                            <table class="md-table">
                                <thead>
                                    <tr>
                                        <th>Дата и время</th>
                                        <th>Имя файла</th>
                                        <th>Размер</th>
                                        <th>Успешно / Всего</th>
                                        <th>Статус</th>
                                        <th>Действия</th>
                                    </tr>
                                </thead>
                                <tbody id="md-history-tbody">
                                    <tr><td colspan="6" style="text-align: center; padding: 20px;">Загрузка истории...</td></tr>
                                </tbody>
                            </table>
                        </div>
                    </div>
                `;

                footer.innerHTML = `
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.closeModal()">Закрыть</button>
                    <button class="md-btn md-btn-secondary" onclick="window.MultiDeployPlugin.switchTab('new')">➕ Новая отправка</button>
                `;

                var jobs = self.getNativeHistory();
                (function () {
                        var tbody = document.getElementById('md-history-tbody');
                        if (!tbody) return;

                        if (!jobs || jobs.length === 0) {
                            tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: #64748b; padding: 20px;">История пуста</td></tr>';
                            return;
                        }

                        var html = '';
                        jobs.forEach(function (j) {
                            var dateStr = new Date(j.startTime).toLocaleString('ru-RU');
                            var statusBadge = (j.status === 'completed') 
                                ? '<span class="md-badge md-badge-completed">Успешно</span>' 
                                : (j.status === 'failed' ? '<span class="md-badge md-badge-failed">С ошибками</span>' : '<span class="md-badge md-badge-queued">Частично</span>');

                            html += `
                                <tr>
                                    <td style="color: #94a3b8;">${dateStr}</td>
                                    <td><strong>${j.fileName}</strong></td>
                                    <td style="color: #94a3b8;">${self.formatBytes(j.fileSize)}</td>
                                    <td><strong>${j.successCount}</strong> из ${j.totalCount}</td>
                                    <td>${statusBadge}</td>
                                    <td>
                                        <button class="md-btn md-btn-secondary" style="padding: 4px 8px; font-size: 11px;" onclick="window.MultiDeployPlugin.viewHistoryDetails('${j.jobId}')">
                                            Просмотр
                                        </button>
                                    </td>
                                </tr>
                            `;
                        });
                        tbody.innerHTML = html;
                    })();
            },

            viewHistoryDetails: function (jobId) {
                var history = this.getNativeHistory();
                for (var i = 0; i < history.length; i++) {
                    if (history[i].jobId === jobId) {
                        this.nativeJob = history[i];
                        break;
                    }
                }
                this.activeJobId = jobId;
                this.switchTab('monitor');
            },

            formatBytes: function (bytes) {
                if (!bytes || bytes === 0) return '0 Б';
                var k = 1024;
                var sizes = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
                var i = Math.floor(Math.log(bytes) / Math.log(k));
                return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
            }
        };
    };

    // Device-level tab registration hook
    obj.registerPluginTab = function () {
        return {
            tabId: 'multideployTab',
            tabTitle: 'Отправка файлов'
        };
    };

    // Device refresh hook
    obj.onDeviceRefreshEnd = function () {
        var tabContainer = document.getElementById('multideployTab') || document.getElementById('pmultideployTab');
        if (!tabContainer || tabContainer._multideploy_ready) return;
        tabContainer._multideploy_ready = true;

        tabContainer.innerHTML = `
            <div style="padding: 20px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
                <h3 style="margin-top: 0;">📤 Отправка файлов на компьютеры</h3>
                <p style="color: #64748b;">Вы можете отправить файлы как на текущий компьютер, так и сразу на несколько устройств с отслеживанием прогресса.</p>
                <button class="md-btn md-btn-success" style="padding: 10px 18px; font-size: 14px;" onclick="window.MultiDeployPlugin.openModal()">
                    🚀 Открыть мастер массовой отправки файлов
                </button>
            </div>
        `;
    };

    obj.onMultiDeployMessage = function (srv, message) {
        var m = message || srv;
        if (window.MultiDeployPlugin && typeof window.MultiDeployPlugin.receiveServerAction === 'function') {
            window.MultiDeployPlugin.receiveServerAction(m);
        }
    };

    return obj;
};

module.exports.multideploy = module.exports;
