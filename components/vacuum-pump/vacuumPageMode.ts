/**
 * Duas páginas da Vacuum Pump (pedido do dono em 16/11/2026): /maquina-de-vacuo segue com o preço
 * de Black Friday, e /vacuum-pump-standard vende pelo preço cheio, sem Black Friday e sem vídeo.
 * A página só avisa ao servidor de qual das duas veio; quem decide o preço cobrado é o servidor.
 */
export const VACUUM_NORMAL_PATH = '/vacuum-pump-standard';

export function isNormalVacuumPage(): boolean {
    if (typeof window === 'undefined') return false;
    return window.location.pathname.replace(/\/+$/, '') === VACUUM_NORMAL_PATH;
}

/** O que vai em lead, pay e pay_combo: 'normal' no preço cheio, 'bf' na Black Friday. */
export function vacuumOfferMode(): 'normal' | 'bf' {
    return isNormalVacuumPage() ? 'normal' : 'bf';
}
