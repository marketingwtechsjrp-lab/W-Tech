/**
 * Fim da Black Friday da Vacuum Pump (pedido do dono em 27/12/2026): quem abre o link antigo cai na
 * página de preço cheio, que não tem o vídeo nem os textos da promoção.
 *
 * É 302, e não 301, porque a promoção pode voltar: o navegador guarda o 301 e continuaria desviando.
 * Para reativar a página antiga não basta ligar `open_ended` na oferta, é preciso tirar este desvio.
 */
const PROMO_PATH = '/maquina-de-vacuo';
const FULL_PRICE_PATH = '/vacuum-pump-standard';

/** Condição privada e modo de teste só existem na página antiga (lib/vacuumPrivateOffer.ts e lib/vacuumTest.ts). */
const PRIVATE_PARAMS = ['condicao', 'teste'];

/**
 * Destino do link antigo, ou `null` para servir a página pedida. A query segue sem alteração: é ela
 * que leva o código do vendedor (`ref`) e a atribuição da campanha.
 */
export function vacuumPromoRedirect(pathname: string, query: string): string | null {
  if (pathname.replace(/\/+$/, '').toLowerCase() !== PROMO_PATH) return null;
  const params = new URLSearchParams(query);
  if (PRIVATE_PARAMS.some((name) => params.get(name))) return null;
  return FULL_PRICE_PATH + query;
}
