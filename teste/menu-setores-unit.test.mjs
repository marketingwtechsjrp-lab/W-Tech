import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Menu de setores do número oficial sem banco nem Meta: Supabase de mentira e
// fetch do bundle respondendo como a API da Meta.
const { outputFiles } = await build({
    stdin: {
        contents: `
            export { runAIResponder } from './api/_aiReply.ts';
            export { parseMenu, setorEscolhido, payloadLista, textoDoMenu } from './api/_menuSetores.ts';
        `,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    define: { fetch: 'globalThis.__menuFakeFetch' },
    plugins: [{
        name: 'stubs',
        setup(b) {
            b.onResolve({ filter: /^@supabase\/supabase-js$/ }, () => ({ path: 'sb', namespace: 'stub' }));
            b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const createClient = () => ({});', loader: 'js' }));
        },
    }],
});

const dir = mkdtempSync(path.join(tmpdir(), 'menu-test-'));
const file = path.join(dir, 'bundle.mjs');
writeFileSync(file, outputFiles[0].text);
const { runAIResponder, parseMenu, setorEscolhido, payloadLista, textoDoMenu } = await import(pathToFileURL(file).href);
test.after(() => rmSync(dir, { recursive: true, force: true }));

const MENU = {
    ativo: true,
    texto: 'Olá! Escolha o assunto:',
    setores: [
        { id: 'cursos', titulo: 'Cursos', descricao: 'Presenciais e online', atendentes: ['emerson'] },
        { id: 'pecas', titulo: 'Peças e ferramentas', descricao: '', atendentes: [] },
        { id: 'financeiro', titulo: 'Financeiro', descricao: 'Boletos e pagamentos', atendentes: ['tati'] },
    ],
};

function fakeSupabase(tables) {
    const from = (table) => {
        const q = { filters: [], head: false, ord: null, lim: null };
        const rows = () => {
            let r = (tables[table] || []).filter((x) => q.filters.every((f) => f(x)));
            if (q.ord) r = [...r].sort((a, b) => (a[q.ord.k] < b[q.ord.k] ? -1 : 1) * (q.ord.asc ? 1 : -1));
            if (q.lim != null) r = r.slice(0, q.lim);
            return r;
        };
        Object.assign(q, {
            select(_c, opts) { if (opts?.head) q.head = true; return q; },
            eq(k, v) { q.filters.push((r) => r[k] === v); return q; },
            gte(k, v) { q.filters.push((r) => r[k] >= v); return q; },
            in(k, vs) { q.filters.push((r) => vs.includes(r[k])); return q; },
            ilike(k, pat) { const s = pat.replace(/%/g, ''); q.filters.push((r) => String(r[k] || '').includes(s)); return q; },
            order(k, o) { q.ord = { k, asc: o?.ascending !== false }; return q; },
            limit(n) { q.lim = n; return q; },
            maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
            single() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
            insert(v) { (tables[table] ||= []).push(...[].concat(v)); return q; },
            update(v) {
                const alvo = () => (tables[table] || []).filter((x) => q.filters.every((f) => f(x)));
                return { eq(k, val) { q.filters.push((r) => r[k] === val); alvo().forEach((r) => Object.assign(r, v)); return Promise.resolve({ error: null }); } };
            },
            then(res, rej) { const d = rows(); return Promise.resolve({ data: q.head ? null : d, count: d.length, error: null }).then(res, rej); },
        });
        return q;
    };
    return { from };
}

const WA = '5517999990000';
function tables({ status = 'bot', menu = MENU, msgs = [], leads = [] } = {}) {
    return {
        SITE_Config: [{ key: 'wa_menu_setores', value: JSON.stringify(menu) }],
        SITE_WhatsAppAIConfig: [{ enabled: true, working_hours: { start: 0, end: 24, days: [0, 1, 2, 3, 4, 5, 6] }, fallback_message: 'x' }],
        SITE_WhatsAppCloudConversations: [{ id: 'c1', wa_id: WA, profile_name: 'Cliente', status, bot_enabled: true }],
        SITE_WhatsAppCloudMessages: msgs,
        SITE_Users: [
            { id: 'emerson', name: 'Emerson', status: 'Active', role: 'Atendente' },
            { id: 'michael', name: 'Michael', status: 'Active', role: 'Atendente' },
            { id: 'tati', name: 'tati', status: 'Active', role: 'Financeiro' },
        ],
        SITE_Leads: leads,
    };
}

function captureFetch(ok = true) {
    const sent = [];
    globalThis.__menuFakeFetch = async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return { ok, json: async () => (ok ? { messages: [{ id: `wamid.${sent.length}` }] } : { error: { message: 'recusado' } }) };
    };
    return sent;
}

const cloud = { accessToken: 't', apiVersion: 'v20.0', phoneNumberId: '1' };
const agoraISO = (deltaMs = 0) => new Date(Date.now() + deltaMs).toISOString();
const run = (t, text, escolhaId = null) =>
    runAIResponder(fakeSupabase(t), cloud, { conversationId: 'c1', waId: WA, incomingText: text, escolhaId });

test('menu inválido ou sem setor fica desligado', () => {
    assert.equal(parseMenu(''), null);
    assert.equal(parseMenu('{quebrado'), null);
    assert.equal(parseMenu(JSON.stringify({ ativo: true, setores: [] })), null);
    assert.equal(parseMenu(JSON.stringify({ ...MENU, ativo: 'sim' })).ativo, false);
});

test('reconhece toque, número e nome do setor, mas não frase solta', () => {
    const m = parseMenu(JSON.stringify(MENU));
    assert.equal(setorEscolhido(m, 'qualquer', 'setor:financeiro').id, 'financeiro');
    assert.equal(setorEscolhido(m, '2').id, 'pecas');
    assert.equal(setorEscolhido(m, 'Opção 3').id, 'financeiro');
    assert.equal(setorEscolhido(m, '1.').id, 'cursos');
    assert.equal(setorEscolhido(m, 'curso').id, 'cursos');
    assert.equal(setorEscolhido(m, 'PEÇAS').id, 'pecas');
    assert.equal(setorEscolhido(m, '9'), null);
    assert.equal(setorEscolhido(m, 'quero saber do curso de suspensão'), null);
});

test('lista da Meta respeita os limites de título e leva o id do setor', () => {
    const m = parseMenu(JSON.stringify({ ...MENU, setores: [{ id: 'x', titulo: 'Um título bem comprido demais aqui', atendentes: [] }] }));
    const p = payloadLista(m, WA);
    const row = p.interactive.action.sections[0].rows[0];
    assert.equal(row.id, 'setor:x');
    assert.ok(row.title.length <= 24);
    assert.equal(p.interactive.type, 'list');
});

test('primeira mensagem recebe a lista e a conversa fica com o robô', async () => {
    const sent = captureFetch();
    const t = tables({ status: 'bot' });
    await run(t, 'boa tarde');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'interactive');
    assert.equal(t.SITE_WhatsAppCloudMessages.at(-1).body, textoDoMenu(parseMenu(JSON.stringify(MENU))));
    assert.equal(t.SITE_WhatsAppCloudConversations[0].status, 'bot');
    assert.equal(t.SITE_Leads.length, 0);
});

test('toque no setor manda para a roleta daquele setor e confirma', async () => {
    const sent = captureFetch();
    const menuEnviado = textoDoMenu(parseMenu(JSON.stringify(MENU)));
    const t = tables({ msgs: [{ conversation_id: 'c1', direction: 'out', body: menuEnviado, timestamp: agoraISO(-60000) }] });
    await run(t, 'Financeiro', 'setor:financeiro');
    assert.equal(t.SITE_Leads[0].assigned_to, 'tati');
    assert.match(t.SITE_Leads[0].internal_notes, /Setor escolhido no menu: Financeiro/);
    assert.equal(t.SITE_WhatsAppCloudConversations[0].status, 'pendente');
    assert.match(sent[0].text.body, /Financeiro/);
    assert.match(sent[0].text.body, /tati/);
});

test('dono atual é mantido quando é do setor; senão o setor assume', async () => {
    captureFetch();
    const lead = () => [{ id: 'l1', phone: WA, status: 'New', assigned_to: 'michael', internal_notes: '' }];
    const comMichael = { ...MENU, setores: MENU.setores.map((s) => (s.id === 'cursos' ? { ...s, atendentes: ['emerson', 'michael'] } : s)) };
    const t1 = tables({ menu: comMichael, leads: lead() });
    await run(t1, '1');
    assert.equal(t1.SITE_Leads[0].assigned_to ?? 'michael', 'michael');

    const t2 = tables({ leads: lead() });
    await run(t2, '3');
    assert.equal(t2.SITE_Leads[0].assigned_to, 'tati');
});

test('setor sem atendente usa a roleta geral', async () => {
    captureFetch();
    const t = tables();
    await run(t, '2');
    assert.ok(['emerson', 'michael'].includes(t.SITE_Leads[0].assigned_to));
});

test('quem já viu o menu e escreve outra coisa vai para a roleta geral', async () => {
    const sent = captureFetch();
    const menuEnviado = textoDoMenu(parseMenu(JSON.stringify(MENU)));
    const t = tables({ msgs: [{ conversation_id: 'c1', direction: 'out', body: menuEnviado, timestamp: agoraISO(-60000) }] });
    await run(t, 'quanto custa a máquina?');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'text');
    assert.match(t.SITE_Leads[0].internal_notes, /Não escolheu setor/);
    assert.equal(t.SITE_WhatsAppCloudConversations[0].status, 'pendente');
});

test('conversa encerrada há pouco não reabre o menu com um "obrigado"', async () => {
    const sent = captureFetch();
    const t = tables({
        status: 'encerrado',
        msgs: [
            { conversation_id: 'c1', direction: 'out', body: 'até mais', timestamp: agoraISO(-3600000) },
            { conversation_id: 'c1', direction: 'in', body: 'obrigado', timestamp: agoraISO(0) },
        ],
    });
    await run(t, 'obrigado');
    assert.equal(sent.length, 0);
});

test('conversa encerrada há dias recebe o menu de novo', async () => {
    const sent = captureFetch();
    const t = tables({
        status: 'encerrado',
        msgs: [
            { conversation_id: 'c1', direction: 'out', body: 'até mais', timestamp: agoraISO(-3 * 86400000) },
            { conversation_id: 'c1', direction: 'in', body: 'oi', timestamp: agoraISO(0) },
        ],
    });
    await run(t, 'oi');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'interactive');
});

test('conversa já transferida (pendente) ou com atendente não recebe menu', async () => {
    const sent = captureFetch();
    await run(tables({ status: 'humano' }), 'oi');
    await run(tables({ status: 'pendente' }), 'oi');
    assert.ok(sent.every((p) => p.type !== 'interactive'));
});

test('menu desligado mantém o comportamento antigo', async () => {
    const sent = captureFetch();
    const t = tables({ menu: { ...MENU, ativo: false } });
    await run(t, 'oi');
    assert.ok(sent.every((p) => p.type !== 'interactive'));
    assert.equal(t.SITE_WhatsAppCloudConversations[0].status, 'pendente');
});

test('se a Meta recusar o menu, o contato vai para a roleta geral do CRM', async () => {
    captureFetch(false);
    const t = tables();
    await run(t, 'oi');
    assert.equal(t.SITE_Leads.length, 1);
    assert.match(t.SITE_Leads[0].internal_notes, /não pôde ser enviado/);
    assert.equal(t.SITE_WhatsAppCloudConversations[0].status, 'pendente');
    assert.equal(t.SITE_WhatsAppCloudMessages.length, 0);
});
