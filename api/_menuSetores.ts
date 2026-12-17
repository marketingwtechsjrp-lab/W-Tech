import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Menu de setores do número oficial (API da Meta).
 *
 * Quem começa um atendimento recebe uma lista ("Escolher assunto") e a escolha
 * manda o contato para a roleta do setor certo no CRM. A configuração vive em
 * SITE_Config, chave `wa_menu_setores` (JSON), editada no painel:
 *   { ativo, texto, setores: [{ id, titulo, descricao, atendentes: [id de SITE_Users] }] }
 * Setor sem atendente ativo usa a roleta geral.
 */

export const MENU_SETORES_KEY = 'wa_menu_setores';

export interface Setor {
  id: string;
  titulo: string;
  descricao: string;
  atendentes: string[];
}

export interface MenuSetores {
  ativo: boolean;
  texto: string;
  setores: Setor[];
}

/** Limites da lista interativa da Meta. */
const MAX_SETORES = 10;
const MAX_TITULO = 24;
const MAX_DESCRICAO = 72;
const MAX_CORPO = 1024;
export const ROTULO_BOTAO = 'Escolher assunto';
export const PREFIXO_ID = 'setor:';

const corta = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

export const normaliza = (s: string): string =>
  (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/** Lê o JSON do painel. Inválido, vazio ou sem setor → null (menu desligado). */
export function parseMenu(raw: string | null | undefined): MenuSetores | null {
  if (!raw || !raw.trim()) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const vistos = new Set<string>();
  const setores: Setor[] = (Array.isArray(obj.setores) ? obj.setores : [])
    .map((s: any, i: number) => ({
      id: String(s?.id || `s${i + 1}`).trim(),
      titulo: String(s?.titulo || '').trim(),
      descricao: String(s?.descricao || '').trim(),
      atendentes: Array.isArray(s?.atendentes) ? s.atendentes.map((a: any) => String(a)).filter(Boolean) : [],
    }))
    .filter((s: Setor) => {
      if (!s.titulo || vistos.has(s.id)) return false;
      vistos.add(s.id);
      return true;
    })
    .slice(0, MAX_SETORES);
  if (!setores.length) return null;
  return {
    ativo: obj.ativo === true,
    texto: String(obj.texto || '').trim() || 'Olá! Aqui é a Bia, da W-Tech Brasil. 😊\n\nPara te atender mais rápido, escolha o assunto:',
    setores,
  };
}

export async function loadMenu(supabase: SupabaseClient): Promise<MenuSetores | null> {
  const { data, error } = await supabase.from('SITE_Config').select('value').eq('key', MENU_SETORES_KEY).maybeSingle();
  if (error) return null;
  return parseMenu((data as { value?: string | null } | null)?.value);
}

/**
 * Texto do menu como fica no histórico e como reserva em texto puro: a lista
 * numerada também serve a quem responde digitando o número.
 */
export function textoDoMenu(menu: MenuSetores): string {
  const linhas = menu.setores.map((s, i) => `${i + 1}. ${s.titulo}`);
  return corta(`${menu.texto}\n\n${linhas.join('\n')}\n\nToque em "${ROTULO_BOTAO}" ou responda com o número.`, MAX_CORPO);
}

/** Corpo da chamada `messages` da Meta para a lista interativa. */
export function payloadLista(menu: MenuSetores, to: string): Record<string, unknown> {
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: textoDoMenu(menu) },
      action: {
        button: ROTULO_BOTAO,
        sections: [
          {
            title: 'Assuntos',
            rows: menu.setores.map((s) => ({
              id: `${PREFIXO_ID}${s.id}`,
              title: corta(s.titulo, MAX_TITULO),
              ...(s.descricao ? { description: corta(s.descricao, MAX_DESCRICAO) } : {}),
            })),
          },
        ],
      },
    },
  };
}

/**
 * Qual setor o cliente escolheu? Aceita o toque na lista (id), o número digitado
 * ("2", "opção 2", "2."), o título inteiro ou a primeira palavra do título
 * ("financeiro", "cursos", "curso"). Frase solta não conta, para não confundir
 * "quero saber do curso de suspensão" com uma escolha de menu.
 */
export function setorEscolhido(menu: MenuSetores, texto: string, escolhaId?: string | null): Setor | null {
  if (escolhaId && escolhaId.startsWith(PREFIXO_ID)) {
    const id = escolhaId.slice(PREFIXO_ID.length);
    const porId = menu.setores.find((s) => s.id === id);
    if (porId) return porId;
  }
  const t = normaliza(texto).replace(/[.!?)\]]+$/g, '').trim();
  if (!t) return null;

  const num = t.match(/^(?:opcao|opção|op|numero|n)?\s*(\d{1,2})$/);
  if (num) {
    const i = parseInt(num[1], 10) - 1;
    return menu.setores[i] || null;
  }

  for (const s of menu.setores) {
    const titulo = normaliza(s.titulo);
    const primeira = titulo.split(/\s+/)[0];
    const singular = primeira.replace(/s$/, '');
    if (t === titulo || t === primeira || (singular.length >= 4 && t === singular)) return s;
  }
  return null;
}
