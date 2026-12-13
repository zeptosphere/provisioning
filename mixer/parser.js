// parser.js
export function parseMix(text) {
    const lines = text.split('\n');
    const instructions = [];
    const defines = {};
    const keys = [];
    let namespace = 'urn:dev:sodea';

    // Collect a balanced `{ … }` block starting at lines[start]
    function collectJsonBlock(start) {
        let braceCount = 0;
        let block = '';
        let idx = start;

        for (; idx < lines.length; idx++) {
            const raw = lines[idx];
            const t = raw.trim();
            braceCount += (t.match(/{/g) || []).length;
            braceCount -= (t.match(/}/g) || []).length;

            block += (block ? '\n' : '') + raw;
            if (braceCount === 0) break;
        }
        if (braceCount !== 0) {
            throw new Error(`Unterminated JSON block starting on line ${start + 1}`);
        }
        return [block, idx];
    }

    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const line = raw.trim();
        if (!line || line.startsWith('//')) continue;

        // --- define fooId = "urn:…"
        if (line.startsWith('define ')) {
            const m = line.match(/^define\s+(\w+)\s*=\s*"(.*)"$/);
            if (!m) throw new Error(`Invalid define on line ${i + 1}: ${line}`);
            const [, key, val] = m;
            defines[key] = val;
            continue;
        }

        // --- namespace urn:dev:test:acme
        if (line.startsWith('namespace ')) {
            const m = line.match(/^namespace\s+(\S+)$/);
            if (!m) throw new Error(`Invalid namespace on line ${i + 1}: ${line}`);
            namespace = m[1].replace(/\/+$/, '');
            continue;
        }

        // --- key watcherId = "price-watcher"   -> stable identity in the namespace
        if (line.startsWith('key ')) {
            const m = line.match(/^key\s+(\w+)\s*=\s*"([^"]+)"$/);
            if (!m) throw new Error(`Invalid key on line ${i + 1}: ${line}`);
            const [, name, literal] = m;
            const id = `${namespace}:${literal}`;
            defines[name] = id;
            keys.push({ name, key: literal, id });
            continue;
        }

        // --- create fooId { … }   OR   create "urn:…"{ … }
        if (line.startsWith('create ') || line.startsWith('ensure ')) {
            const kind = line.startsWith('ensure ') ? 'ensure' : 'create';
            // match either identifier or quoted string
            const m = line.match(/^(?:create|ensure)\s+(?:"([^"]+)"|(\w+))\s*(\{)?/);
            if (!m) throw new Error(`Invalid create on line ${i + 1}: ${line}`);
            const rawId = m[2] || m[1];
            const id = defines[rawId] || rawId;

            // find and collect entire JSON block
            let jsonStartLine = i;
            if (!m[3]) {
                // brace not on same line, advance until we see it
                while (jsonStartLine < lines.length && !lines[jsonStartLine].includes('{')) {
                    jsonStartLine++;
                }
                if (jsonStartLine >= lines.length) {
                    throw new Error(`Missing '{' for create block starting line ${i + 1}`);
                }
            }
            const [blockText, endIdx] = collectJsonBlock(jsonStartLine);
            i = endIdx;

            // chop off everything before the first '{'
            const jsonText = blockText.slice(blockText.indexOf('{'));

            // substitute any Id references inside
            const safe = jsonText.replace(/\b(\w+Id)\b/g, (all, key) => {
                if (!(key in defines)) {
                    throw new Error(`Undefined identifier in create JSON: ${key}`);
                }
                return `"${defines[key]}"`;
            });

            let obj;
            try {
                obj = JSON.parse(safe);
            } catch (e) {
                throw new Error(
                    `Invalid JSON in create block starting line ${i + 1}:\n${safe}\n↳ ${e.message}`
                );
            }

            instructions.push({ type: kind, id, object: obj });
            continue;
        }

        // --- update fooId { ... }
        if (line.startsWith('update ')) {
            const m = line.match(/^update\s+(?:"([^"]+)"|(\w+))\s*(\{)?/);
            if (!m) throw new Error(`Invalid update on line ${i + 1}: ${line}`);
            const rawId = m[2] || m[1];
            const id = defines[rawId] || rawId;

            let jsonStartLine = i;
            if (!m[3]) {
                while (jsonStartLine < lines.length && !lines[jsonStartLine].includes('{')) {
                    jsonStartLine++;
                }
                if (jsonStartLine >= lines.length) {
                    throw new Error(`Missing '{' for update block starting line ${i + 1}`);
                }
            }

            const [blockText, endIdx] = collectJsonBlock(jsonStartLine);
            i = endIdx;

            const jsonText = blockText.slice(blockText.indexOf('{'));
            const safe = jsonText.replace(/\b(\w+Id)\b/g, (all, key) => {
                if (!(key in defines)) throw new Error(`Undefined identifier in update JSON: ${key}`);
                return `"${defines[key]}"`;
            });

            let updates;
            try {
                updates = JSON.parse(safe);
            } catch (e) {
                throw new Error(
                    `Invalid JSON in update block starting line ${i + 1}:\n${safe}\n↳ ${e.message}`
                );
            }

            instructions.push({ type: 'update', id, updates });
            continue;
        }

        // --- link foo.prop -> bar
        if (line.startsWith('link ')) {
            const m = line.match(/^link\s+(\w+)\.(\w+)\s*->\s*(\w+)/);
            if (!m) throw new Error(`Invalid link on line ${i + 1}: ${line}`);
            const [, from, prop, to] = m;
            instructions.push({
                type: 'link',
                from: defines[from] || from,
                property: prop,
                to: defines[to] || to
            });
            continue;
        }

        // --- hook foo.onName: js [code...]
        if (line.startsWith('hook ')) {
            const m = line.match(/^hook\s+(\w+)\.(\w+):\s*(\w+)(.*)$/);
            if (!m) throw new Error(`Invalid hook on line ${i + 1}: ${line}`);
            const [, foo, hookName, lang, rest] = m;
            const codeLines = [];
            if (rest.trim()) {
                codeLines.push(rest.trim());
            } else {
                // grab until next instruction
                while (++i < lines.length) {
                    if (/^(define|create|ensure|namespace|key|link|hook|subscribe|emit|watch|onChange)\b/.test(lines[i].trim())) {
                        i--; break;
                    }
                    codeLines.push(lines[i]);
                }
            }
            instructions.push({
                type: 'hook',
                id: defines[foo] || foo,
                hook: hookName,
                language: lang,
                code: codeLines.join('\n')
            });
            continue;
        }

        // --- subscribe foo.onEvent = EVT [where {...}]
        if (line.startsWith('subscribe ')) {
            const m = line.match(
                /^subscribe\s+(\w+)\.onEvent\s*=\s*(\w+)(?:\s+where\s+(.+))?$/
            );
            if (!m) throw new Error(`Invalid subscribe on line ${i + 1}: ${line}`);
            const [, foo, eventType, filterJson] = m;
            let filter = {};
            if (filterJson) {
                const safe = filterJson.replace(/\b(\w+Id)\b/g, (_, key) => {
                    if (!(key in defines)) throw new Error(`Undefined identifier in subscribe filter: ${key}`);
                    return `"${defines[key]}"`;
                });
                filter = JSON.parse(safe);
            }
            instructions.push({
                type: 'subscribe',
                id: defines[foo] || foo,
                eventType,
                filter
            });
            continue;
        }

        // --- emit foo.event = EVT with { ... }
        if (line.startsWith('emit ')) {
            const m = line.match(/^emit\s+(\w+)\.event\s*=\s*(\w+)\s+with/);
            if (!m) throw new Error(`Invalid emit on line ${i + 1}: ${line}`);
            const [, foo, eventType] = m;
            // find JSON block start
            let j = i;
            while (j < lines.length && !lines[j].includes('{')) j++;
            if (j >= lines.length) {
                throw new Error(`Missing '{' for emit payload starting line ${i + 1}`);
            }
            const [blockText, endIdx] = collectJsonBlock(j);
            i = endIdx;

            const jsonText = blockText.slice(blockText.indexOf('{'));
            const safe = jsonText.replace(/\b(\w+Id)\b/g, (all, key) => {
                if (!(key in defines)) throw new Error(`Undefined identifier in emit payload: ${key}`);
                return `"${defines[key]}"`;
            });

            let payload;
            try {
                payload = JSON.parse(safe);
            } catch (e) {
                throw new Error(
                    `Invalid JSON in emit payload starting line ${i + 1}:\n${safe}\n↳ ${e.message}`
                );
            }

            instructions.push({
                type: 'emit',
                id: defines[foo] || foo,
                eventType,
                payload
            });
            continue;
        }

        // --- watch foo
        if (line.startsWith('watch ')) {
            const m = line.match(/^watch\s+(\w+)/);
            if (!m) throw new Error(`Invalid watch on line ${i + 1}: ${line}`);
            const [, foo] = m;
            instructions.push({ type: 'watch', id: defines[foo] || foo });
            continue;
        }

        // --- onChange foo ...
        if (line.startsWith('onChange ')) {
            const parts = line.split(/\s+/);
            if (parts.length < 3) throw new Error(`Invalid onChange on line ${i + 1}: ${line}`);
            const [, foo, ...msgParts] = parts;
            instructions.push({
                type: 'onChange',
                id: defines[foo] || foo,
                message: msgParts.join(' ')
            });
            continue;
        }

        throw new Error(`Unknown instruction on line ${i + 1}: ${line}`);
    }

    instructions.namespace = namespace;
    instructions.keys = keys;
    return instructions;
}
