import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Recesso do número oficial sem banco nem Meta: o Supabase é um objeto de mentira
// e o fetch do bundle responde como a API da Meta.
const { outputFiles } = await build({
    stdin: {
        contents: `
            export { responderRecesso } from './api/_aiReply.ts';
            export { recessoAtivo, hojeBrasilia } from './api/_recesso.ts';
        `,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
    define: { fetch: 'globalThis.__recessoFakeFetch' },
    plugins: [{
        name: 'stubs',
        setup(b) {
            b.onResolve({ filter: /^@supabase\/supabase-js$/ }, () => ({ path: 'sb', namespace: 'stub' }));
            b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const createClient = () => ({});', loader: 'js' }));
        },
    }],
});

const dir = mkdtempSync(path.join(tmpdir(), 'recesso-test-'));
const file = path.join(dir, 'bundle.mjs');
writeFileSync(file, outputFiles[0].text);
const { responderRecesso, recessoAtivo, hojeBrasilia } = await import(pathToFileURL(file).href);
test.after(() => rmSync(dir, { recursive: true, force: true }));

const MSG = 'Olá! A W-TECH está em recesso de 17/12 a 03/01. Voltamos a atender em 04/01.';
const CFG = { inicio: '2026-12-17', fim: '2027-01-03', mensagem: MSG };
const ms = (iso) => new Date(iso).getTime();

/** Supabase de mentira: guarda linhas por tabela e aplica só os filtros usados aqui. */
function fakeSupabase(tables) {
    const log = { inserts: [], updates: [] };
    const from = (table) => {
        const q = { filters: [], op: 'select', head: false };
        const rows = () => (tables[table] || []).filter((r) => q.filters.every((f) => f(r)));
        const result = () => {
            const data = rows();
            return { data: q.head ? null : data, count: data.length, error: null };
        };
        Object.assign(q, {
            select(_c, opts) { if (opts?.head) q.head = true; return q; },
            eq(k, v) { q.filters.push((r) => r[k] === v); return q; },
            gte(k, v) { q.filters.push((r) => r[k] >= v); return q; },
            in(k, vs) { q.filters.push((r) => vs.includes(r[k])); return q; },
            ilike(k, pat) { const s = pat.replace(/%/g, ''); q.filters.push((r) => String(r[k] || '').includes(s)); return q; },
            limit() { return q; },
            maybeSingle() { return Promise.resolve({ data: rows()[0] || null, error: null }); },
            insert(v) { log.inserts.push({ table, v }); (tables[table] ||= []).push(...[].concat(v)); return q; },
            update(v) { log.updates.push({ table, v }); return q; },
            upsert(v) { log.inserts.push({ table, v }); return q; },
            then(res, rej) { return Promise.resolve(result()).then(res, rej); },
        });
        return q;
    };
    return { from, log };
}

function baseTables(config = CFG, extra = []) {
    return {
        SITE_Config: [
            { key: 'wa_recesso_inicio', value: config.inicio },
            { key: 'wa_recesso_fim', value: config.fim },
            { key: 'wa_recesso_mensagem', value: config.mensagem },
        ],
        SITE_Users: [{ id: 'u1', name: 'Fulano Vendas', status: 'Active', role: 'Vendedor' }],
        SITE_Leads: [],
        SITE_WhatsAppCloudConversations: [{ id: 'c1', wa_id: '5517999990000', profile_name: 'Cliente' }],
        SITE_WhatsAppCloudMessages: extra,
    };
}

const cloud = { accessToken: 't', apiVersion: 'v20.0', phoneNumberId: '1' };
const args = { conversationId: 'c1', waId: '5517999990000', incomingText: 'quero um orçamento' };

function captureFetch(ok = true) {
    const sent = [];
    globalThis.__recessoFakeFetch = async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return { ok, json: async () => (ok ? { messages: [{ id: 'wamid.1' }] } : { error: { message: 'falhou' } }) };
    };
    return sent;
}

test('datas do recesso são inclusivas e em horário de Brasília', () => {
    assert.equal(hojeBrasilia(ms('2026-12-17T02:00:00Z')), '2026-12-16'); // 23h de 16/12 em Brasília
    assert.equal(recessoAtivo(CFG, ms('2026-12-17T02:59:00Z')), false);
    assert.equal(recessoAtivo(CFG, ms('2026-12-17T03:00:00Z')), true);
    assert.equal(recessoAtivo(CFG, ms('2027-01-04T02:59:00Z')), true); // 23h59 de 03/01
    assert.equal(recessoAtivo(CFG, ms('2027-01-04T03:00:00Z')), false);
});

test('sem mensagem, com data inválida ou fim antes do início, o recesso fica desligado', () => {
    const now = ms('2026-12-20T15:00:00Z');
    assert.equal(recessoAtivo(null, now), false);
    assert.equal(recessoAtivo({ ...CFG, mensagem: '  ' }, now), false);
    assert.equal(recessoAtivo({ ...CFG, inicio: '17/12/2026' }, now), false);
    assert.equal(recessoAtivo({ ...CFG, fim: '2026-12-01' }, now), false);
});

test('fora do recesso não faz nada e devolve false', async () => {
    const sent = captureFetch();
    const sb = fakeSupabase(baseTables());
    const r = await responderRecesso(sb, cloud, args, ms('2027-01-05T15:00:00Z'));
    assert.equal(r, false);
    assert.equal(sent.length, 0);
    assert.equal(sb.log.inserts.length, 0);
});

test('no recesso envia a mensagem, grava e manda o contato para o CRM', async () => {
    const sent = captureFetch();
    const tables = baseTables();
    const sb = fakeSupabase(tables);
    const r = await responderRecesso(sb, cloud, args, ms('2026-12-20T15:00:00Z'));
    assert.equal(r, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text.body, MSG);
    const lead = tables.SITE_Leads[0];
    assert.equal(lead.assigned_to, 'u1');
    assert.match(lead.internal_notes, /RECESSO/);
    assert.ok(tables.SITE_WhatsAppCloudMessages.some((m) => m.body === MSG && m.direction === 'out'));
});

test('quem já recebeu o aviso neste recesso não recebe de novo', async () => {
    const sent = captureFetch();
    const ja = [{ conversation_id: 'c1', direction: 'out', body: MSG, timestamp: '2026-12-18T12:00:00.000Z' }];
    const sb = fakeSupabase(baseTables(CFG, ja));
    const r = await responderRecesso(sb, cloud, args, ms('2026-12-20T15:00:00Z'));
    assert.equal(r, true);
    assert.equal(sent.length, 0);
});

test('aviso de um recesso anterior não impede o aviso do atual', async () => {
    const sent = captureFetch();
    const antigo = [{ conversation_id: 'c1', direction: 'out', body: MSG, timestamp: '2025-12-20T12:00:00.000Z' }];
    const sb = fakeSupabase(baseTables(CFG, antigo));
    await responderRecesso(sb, cloud, args, ms('2026-12-20T15:00:00Z'));
    assert.equal(sent.length, 1);
});

test('se a Meta recusar, nada é gravado e a próxima mensagem tenta de novo', async () => {
    captureFetch(false);
    const tables = baseTables();
    const sb = fakeSupabase(tables);
    const r = await responderRecesso(sb, cloud, args, ms('2026-12-20T15:00:00Z'));
    assert.equal(r, true);
    assert.equal(tables.SITE_WhatsAppCloudMessages.length, 0);
});
