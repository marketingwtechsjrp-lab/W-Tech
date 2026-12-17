import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Recesso do atendimento no número oficial (API da Meta).
 *
 * Quem escreve para o número fixo pelo site durante o recesso recebe UMA vez a
 * mensagem de recesso, e o contato continua indo para o CRM (roleta), para a
 * equipe responder na volta. Tudo vem do painel (SITE_Config):
 *   wa_recesso_inicio    primeiro dia do recesso, AAAA-MM-DD (horário de Brasília)
 *   wa_recesso_fim       último dia do recesso, AAAA-MM-DD (inclusive)
 *   wa_recesso_mensagem  texto enviado ao cliente
 * Sem início, fim ou mensagem, o recesso fica desligado.
 */

export const RECESSO_KEYS = ['wa_recesso_inicio', 'wa_recesso_fim', 'wa_recesso_mensagem'] as const;

export interface RecessoConfig {
  inicio: string;
  fim: string;
  mensagem: string;
}

const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Data de hoje em Brasília, AAAA-MM-DD (o servidor pode estar em UTC). */
export function hojeBrasilia(nowMs: number = Date.now()): string {
  // Brasília não tem horário de verão desde 2019: UTC−3 fixo.
  return new Date(nowMs - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Recesso válido e em vigor agora? Datas inclusivas, em horário de Brasília. */
export function recessoAtivo(cfg: RecessoConfig | null, nowMs: number = Date.now()): boolean {
  if (!cfg) return false;
  const { inicio, fim, mensagem } = cfg;
  if (!mensagem.trim() || !DATA_RE.test(inicio) || !DATA_RE.test(fim) || fim < inicio) return false;
  const hoje = hojeBrasilia(nowMs);
  return hoje >= inicio && hoje <= fim;
}

/** Início do recesso como instante (00h00 de Brasília), para buscar o que já foi enviado. */
export function inicioRecessoISO(cfg: RecessoConfig): string {
  return new Date(`${cfg.inicio}T00:00:00-03:00`).toISOString();
}

export async function loadRecesso(supabase: SupabaseClient): Promise<RecessoConfig | null> {
  const { data, error } = await supabase
    .from('SITE_Config')
    .select('key, value')
    .in('key', RECESSO_KEYS as unknown as string[]);
  if (error || !data) return null;
  const map: Record<string, string> = {};
  for (const row of data as Array<{ key: string; value: string | null }>) map[row.key] = (row.value || '').trim();
  return {
    inicio: map['wa_recesso_inicio'] || '',
    fim: map['wa_recesso_fim'] || '',
    mensagem: map['wa_recesso_mensagem'] || '',
  };
}
