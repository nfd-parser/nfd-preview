(function (global) {
    'use strict';

    const maxSize = 1024 * 1024;
    const requests = new WeakMap();
    const subtitleNames = new Set(['srt', 'vtt', 'ass', 'ssa']);

    function timestamp(value) {
        const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})(?:[ \t].*)?$/.exec(value.trim());
        if (!match) return '';
        return (match[1] || '0').padStart(2, '0') + ':' + match[2] + ':' + match[3] + '.' + match[4].padEnd(3, '0');
    }

    function plainText(value) {
        // Movi interprets styling markup in its subtitle renderer.
        return value.replace(/<\/?(?:i|b|u)>/gi, '')
            .replace(/&(?:amp;)*(?:lt;|#0*60;|#x0*3c;)|</gi, '＜')
            .replace(/&(?:amp;)*(?:gt;|#0*62;|#x0*3e;)|>/gi, '＞');
    }

    function asVtt(text, name) {
        const ext = String(name || '').split('.').pop().toLowerCase();
        const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
        if (ext === 'vtt' && !/^WEBVTT(?:\s|$)/.test(source)) return '';
        if (ext === 'srt' || ext === 'vtt') {
            const cues = source.split(/\n\s*\n/).map(block => {
                const lines = block.trim().split('\n');
                const index = lines.findIndex(line => line.includes('-->'));
                if (index < 0) return '';
                const times = lines[index].split('-->').map(timestamp);
                return times.length === 2 && times.every(Boolean) && lines.length > index + 1
                    ? times.join(' --> ') + '\n' + plainText(lines.slice(index + 1).join('\n')) : '';
            }).filter(Boolean);
            return cues.length ? 'WEBVTT\n\n' + cues.join('\n\n') : '';
        }
        if (ext !== 'ass' && ext !== 'ssa') return '';
        const cues = [];
        let events = false;
        let columns = [];
        for (const line of source.split('\n')) {
            if (line.startsWith('[')) events = line.trim().toLowerCase() === '[events]';
            if (!events) continue;
            if (/^Format:/i.test(line)) columns = line.slice(7).split(',').map(item => item.trim().toLowerCase());
            if (!/^Dialogue:/i.test(line) || columns.at(-1) !== 'text') continue;
            const fields = line.slice(9).split(',');
            const start = timestamp(fields[columns.indexOf('start')] || '');
            const end = timestamp(fields[columns.indexOf('end')] || '');
            if (!start || !end || fields.length < columns.length) continue;
            const body = fields.slice(columns.length - 1).join(',').replace(/\{[^}]*}/g, '')
                .replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ')
                .trim();
            if (body) cues.push(start + ' --> ' + end + '\n' + plainText(body));
        }
        return cues.length ? 'WEBVTT\n\n' + cues.join('\n\n') : '';
    }

    function searchName(name) {
        return String(name || '').replace(/\.(?:mkv|mp4|webm|mov|avi|ts|m2ts|mts|hevc|h265|m4v|flv|mpg|mpeg|wmv|3gp|rm|rmvb|f4v)$/i, '')
            .replace(/(?:^|[\s._-])(?:2160p|1080p|720p|480p|bluray|web[ ._-]?dl|webrip|h[ ._-]?26[45]|hevc)(?:[\s._-]|$).*$/i, '')
            .replace(/[._]+/g, ' ').trim().slice(0, 160);
    }

    function sibling() {
        if (global.parent === global) return Promise.resolve(null);
        return new Promise(resolve => {
            const id = global.crypto?.randomUUID?.() || Date.now() + '-' + Math.random();
            let timeout;
            const finish = (result) => {
                global.clearTimeout(timeout);
                global.removeEventListener('message', receive);
                resolve(result);
            };
            const receive = (event) => {
                if (event.source !== global.parent || event.origin !== global.location.origin || event.data?.id !== id) return;
                if (event.data.type === 'nfd-subtitles-pending') {
                    global.clearTimeout(timeout);
                    timeout = global.setTimeout(() => finish(null), 14000);
                } else if (event.data.type === 'nfd-subtitles-result') finish(event.data.subtitle || null);
            };
            global.addEventListener('message', receive);
            timeout = global.setTimeout(() => finish(null), 500);
            global.parent.postMessage({type:'nfd-subtitles-request', id}, global.location.origin);
        });
    }

    function authHeaders() {
        try {
            const token = localStorage.getItem('nfd_user_token');
            const apiKey = localStorage.getItem('nfd_user_api_key');
            if (token) return {Authorization: 'Bearer ' + token};
            if (apiKey) return {'X-API-Key': apiKey};
        } catch (_) { /* Storage can be disabled by the browser. */ }
        return null;
    }

    async function api(path, headers) {
        const response = await global.fetch('/v2/subtitles/' + path, {
            headers, credentials:'same-origin', redirect:'error', signal:AbortSignal.timeout(17000)
        });
        if (!response.ok) throw new Error('字幕服务暂不可用');
        const result = await response.json();
        if (!result.success) throw new Error(result.msg || '字幕服务暂不可用');
        return result.data;
    }

    function mount(root, name, apply) {
        const previous = requests.get(root);
        previous?.remove();
        const panel = document.createElement('div');
        panel.style.cssText = 'position:absolute;top:48px;right:12px;z-index:25;max-width:min(320px,72vw);padding:8px;border-radius:6px;background:#18202aed;color:#fff;font:13px/1.5 sans-serif';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = '字幕';
        const choices = document.createElement('div');
        choices.hidden = true;
        panel.append(toggle, choices);
        toggle.addEventListener('click', () => { choices.hidden = !choices.hidden; });
        const status = document.createElement('p');
        status.style.margin = '6px 0';
        choices.append(status);
        if (global.getComputedStyle(root).position === 'static') root.style.position = 'relative';
        root.append(panel);
        requests.set(root, panel);
        const current = () => panel.isConnected && requests.get(root) === panel;

        const load = async subtitle => {
            if (!current() || typeof subtitle?.text !== 'string' || subtitle.text.length > maxSize) return false;
            const vtt = asVtt(subtitle.text, subtitle.name);
            if (!vtt) return false;
            const label = String(subtitle.name || '外挂字幕').slice(0, 160);
            const file = new File([vtt], 'subtitle.vtt', {type:'text/vtt'});
            const loaded = await apply(file, label);
            if (loaded !== false && current()) status.textContent = '已加载 ' + label;
            return loaded !== false;
        };

        const upload = document.createElement('input');
        upload.type = 'file';
        upload.accept = [...subtitleNames].map(value => '.' + value).join(',');
        upload.setAttribute('aria-label','导入本地字幕');
        upload.style.display = 'block';
        upload.style.maxWidth = '100%';
        upload.addEventListener('change', async () => {
            const file = upload.files?.[0];
            if (!file) return;
            try {
                if (file.size > maxSize || !await load({name:file.name,text:await file.text()})) status.textContent = '无法读取该字幕文件';
            } catch (_) { status.textContent = '无法读取该字幕文件'; }
            upload.value = '';
        });
        choices.append(upload);

        (async () => {
            status.textContent = '正在检查同目录字幕';
            const found = await sibling();
            if (!current()) return;
            if (found && await load(found).catch(() => false)) return;
            const headers = authHeaders();
            const query = searchName(name);
            if (!headers || !query || query === '未命名文件') {
                status.textContent = '可导入本地字幕';
                return;
            }
            status.textContent = '正在搜索在线字幕';
            const results = await api('search?q=' + encodeURIComponent(query), headers);
            if (!current()) return;
            status.textContent = results.length ? '选择在线字幕' : '未找到在线字幕';
            for (const item of results) {
                const button = document.createElement('button');
                button.type = 'button';
                button.textContent = item.title;
                button.style.cssText = 'display:block;margin:5px 0;max-width:100%;overflow-wrap:anywhere;text-align:left';
                button.addEventListener('click', async () => {
                    button.disabled = true;
                    try {
                        const subtitle = await api('file?id=' + encodeURIComponent(item.id) + '&q=' + encodeURIComponent(query), headers);
                        if (!await load(subtitle)) status.textContent = '该结果没有可加载的字幕';
                    } catch (_) { status.textContent = '该字幕暂时无法下载'; }
                    finally { button.disabled = false; }
                });
                choices.append(button);
            }
            if (results.length) choices.hidden = false;
        })().catch(() => { if (current()) status.textContent = '在线字幕暂不可用，可导入本地字幕'; });
    }

    if (typeof module === 'object') module.exports = {asVtt, searchName};
    else global.NfdSubtitles = {mount};
})(globalThis);
