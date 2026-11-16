import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, CheckCircle2, ChevronDown, Copy, CreditCard, Layers, Lock, Plus, QrCode, RotateCcw, ShieldCheck, ShoppingCart, Timer, Truck, User, X } from 'lucide-react';
import { pushBeginCheckout, pushLead } from '../../lib/dataLayer';
import { getLeadTrackingFields, getMetaBrowserIds } from '../../lib/tracking';
import {
    VACUUM_ITEM_NAME,
    computeVacuumCart,
    documentType,
    formatBRL,
    isValidEmail,
    normalizeBrPhone,
    vacuumFilledFields,
} from '../../lib/vacuumOffer';
import {
    maskCep,
    maskDocument,
    maskPhone,
    timeParts,
    vacuumApi,
    whatsappLink,
    type VacuumOffer,
    type VacuumPix,
    type VacuumShippingQuote,
} from './vacuumApi';
import { ComboImage, VACUUM_IMAGES } from './vacuumMedia';
import {
    clearCheckoutInProgress,
    markCheckoutInProgress,
    trackCheckoutExit,
    trackCheckoutProblem,
    trackCheckoutStep,
    type CheckoutExit,
    type CheckoutExitInfo,
    type CheckoutStepName,
} from './vacuumCheckoutTracking';
import { clearCheckoutDraft, readCheckoutDraft, saveCheckoutDraft } from './vacuumCheckoutDraft';
import { identifyVacuumBuyer, trackVacuumAddPaymentInfo, trackVacuumInitiateCheckout, trackVacuumLead } from './vacuumMeta';
import { loadMercadoPagoSdk, warmUpMercadoPago } from './mercadoPagoSdk';
import VacuumComboPayment from './VacuumComboPayment';
import { isVacuumTest } from './vacuumTestMode';

const BRICK_CONTAINER = 'vp-payment-brick';
const FUNNEL = 'vacuum_pump_bf' as const;
const FORM_CONTACT = 'vp-form-dados';
const FORM_DELIVERY = 'vp-form-entrega';
const STEP_NAMES: CheckoutStepName[] = ['cart', 'contact', 'delivery', 'payment'];
/** Sem o formulário do cartão depois disso, a pessoa provavelmente desiste: o painel precisa saber. */
const BRICK_SLOW_MS = 20_000;

interface Props {
    offer: VacuumOffer;
    now: number;
    initialBumps?: string[];
    initialCep?: string;
    onClose: () => void;
    onOfferChanged: () => void;
}

/** A ordem é a do menor esforço: escolher, deixar o contato e só então endereço e pagamento. */
type Step = 0 | 1 | 2 | 3;
type Screen = 'form' | 'review';
type PayMethod = 'card' | 'pix' | 'combo';

/** O Mercado Pago pede parcela de pelo menos R$ 5: abaixo disso, menos opções. */
const MIN_INSTALLMENT_VALUE = 5;

const STEPS = [
    { label: 'Carrinho', Icon: ShoppingCart },
    { label: 'Seus dados', Icon: User },
    { label: 'Entrega', Icon: Truck },
    { label: 'Pagamento', Icon: CreditCard },
    { label: 'Concluir', Icon: CheckCircle2 },
];

const Field: React.FC<{ label: string; error?: string; children: React.ReactNode; className?: string }> = ({ label, error, children, className }) => (
    <label className={`block ${className || ''}`}>
        <span className="vp-field-label">{label}</span>
        {children}
        {error && <span role="alert" className="mt-1 block text-sm vp-red">{error}</span>}
    </label>
);

function pixTimeLeft(parts: ReturnType<typeof timeParts>): string {
    const hours = parts.days * 24 + parts.hours;
    return hours > 0 ? `${hours} h ${parts.minutes} min` : `${parts.minutes} min ${String(parts.seconds).padStart(2, '0')} s`;
}

const VacuumCheckout: React.FC<Props> = ({ offer, now, initialBumps = [], initialCep = '', onClose, onOfferChanged }) => {
    const navigate = useNavigate();
    // Quem volta continua de onde parou. Só vale a etapa que os dados guardados sustentam, e escolher
    // um combo na página recomeça pelo carrinho, para a pessoa ver o que mudou.
    const [draft] = useState(readCheckoutDraft);
    const resumeStep = (): Step => {
        if (!draft || initialBumps.length) return 0;
        if (!draft.checkoutId) return Math.min(draft.step, 1) as Step;
        const { street, number, city, state, cep } = draft.address;
        return draft.step === 3 && !(street && number && city && state && cep) ? 2 : draft.step;
    };
    const [step, setStep] = useState<Step>(resumeStep);
    const [screen, setScreen] = useState<Screen>('form');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
    const [summaryOpen, setSummaryOpen] = useState(false);

    const [checkoutId, setCheckoutId] = useState<string | null>(draft?.checkoutId ?? null);
    const [contact, setContact] = useState(draft?.contact ?? { name: '', phone: '', email: '' });
    const [doc, setDoc] = useState('');
    const [address, setAddress] = useState({
        ...(draft?.address ?? { street: '', number: '', complement: '', neighborhood: '', city: '', state: '' }),
        cep: initialCep || draft?.address.cep || '',
    });
    const [bumps, setBumps] = useState<string[]>(initialBumps.length ? initialBumps : draft?.bumps ?? []);
    const [payMethodState, setPayMethod] = useState<PayMethod>(draft?.payMethod ?? 'card');
    // Condição só no cartão (lib/vacuumPrivateOffer.ts): Pix e combinado nem aparecem.
    const payMethod: PayMethod = offer.card_only ? 'card' : payMethodState;
    const [chosenInstallments, setChosenInstallments] = useState<number | null>(null);
    const [pix, setPix] = useState<VacuumPix | null>(null);
    /** Pagamento combinado: total com a divisão atual e, depois dos cartões reservados, o valor do Pix da parte. */
    const [comboTotal, setComboTotal] = useState<number | null>(null);
    const [comboPixAmount, setComboPixAmount] = useState<number | null>(null);
    const [pixState, setPixState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
    const [pixNonce, setPixNonce] = useState(0);
    const pixIssued = useRef<{ total: number; nonce: number } | null>(null);
    const [copied, setCopied] = useState(false);
    const [brickState, setBrickState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
    const [quote, setQuote] = useState<VacuumShippingQuote | null>(null);
    const [shippingCode, setShippingCode] = useState<string | null>(draft?.shippingCode ?? null);
    const [quoteNonce, setQuoteNonce] = useState(0);

    const cepDigits = address.cep.replace(/\D/g, '');
    const selectedOption = quote?.mode === 'quoted' ? quote.options.find((item) => item.code === shippingCode) : undefined;
    const cart = useMemo(() => computeVacuumCart(offer, bumps, selectedOption?.price ?? 0), [offer, bumps, selectedOption?.price]);
    const cartRef = useRef(cart);
    cartRef.current = cart;
    const maxInstallments = Math.max(1, Math.min(offer.installments, Math.floor(cart.total / MIN_INSTALLMENT_VALUE)));
    const installmentsChoice = Math.min(chosenInstallments ?? maxInstallments, maxInstallments);
    const installmentsRef = useRef(installmentsChoice);
    installmentsRef.current = installmentsChoice;
    const installmentValue = (count: number) => Math.round((cart.total / count) * 100) / 100;
    const payingPix = payMethod === 'pix' && cart.pix_discount > 0;
    const payingCombo = payMethod === 'combo';
    const comboDiscount = payingCombo && comboTotal !== null ? Math.max(0, Math.round((cart.total - comboTotal) * 100) / 100) : 0;
    const summaryInstallments = payMethod === 'card' ? installmentsChoice : maxInstallments;
    const shippingCodeRef = useRef<string | null>(null);
    shippingCodeRef.current = selectedOption?.code ?? null;
    const checkoutIdRef = useRef<string | null>(null);
    checkoutIdRef.current = checkoutId;
    const brickRef = useRef<{ unmount: () => void; update?: (data: { amount: number }) => boolean } | null>(null);
    const firstField = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);

    // Os ouvintes abaixo só são ligados uma vez: é daqui que leem como o carrinho está agora.
    const exitInfoRef = useRef<CheckoutExitInfo | null>(null);
    exitInfoRef.current = screen === 'form'
        ? {
              step: STEP_NAMES[step],
              filled: vacuumFilledFields(STEP_NAMES[step], { ...contact, ...address, doc, payMethod }),
              shipping: quote?.mode === 'free' ? 'gratis' : quote?.mode === 'combine' ? 'combinar' : selectedOption ? `cotado:${Math.round(selectedOption.price)}` : '',
          }
        : null;
    const reportExit = useCallback((how: CheckoutExit) => {
        if (exitInfoRef.current) trackCheckoutExit(how, exitInfoRef.current);
    }, []);

    const closeCheckout = useCallback(() => {
        // O carrinho é uma tela cheia: o Voltar do celular precisa fechar ele, não sair da página.
        if ((window.history.state as { vpCheckout?: boolean } | null)?.vpCheckout) {
            window.history.back();
            return;
        }
        reportExit('closed');
        onClose();
    }, [onClose, reportExit]);

    useEffect(() => {
        if (!isVacuumTest()) pushBeginCheckout({ funnel: FUNNEL, item_name: VACUUM_ITEM_NAME, value: offer.price, currency: 'BRL', provider: 'mercadopago' });
        trackVacuumInitiateCheckout(cartRef.current.total, cartRef.current.bump_ids);
        window.history.pushState({ ...window.history.state, vpCheckout: true }, '');
        const previous = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') closeCheckout();
        };
        const onPop = () => {
            reportExit('closed');
            onClose();
        };
        const onVisibility = () => reportExit(document.hidden ? 'hidden' : 'back');
        window.addEventListener('keydown', onKey);
        window.addEventListener('popstate', onPop);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            document.body.style.overflow = previous;
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('popstate', onPop);
            document.removeEventListener('visibilitychange', onVisibility);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Cada etapa começa do topo, e o nome já vem pronto para digitar.
    useEffect(() => {
        scrollRef.current?.scrollTo({ top: 0 });
        setFieldErrors({});
        if (step === 1 && !contact.name) firstField.current?.focus();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [step, screen]);

    // Toda etapa vista e a última em que a pessoa estava: é o que o painel usa para saber onde ela parou.
    useEffect(() => {
        if (screen !== 'form') return;
        trackCheckoutStep(STEP_NAMES[step]);
        markCheckoutInProgress(STEP_NAMES[step]);
        if (step === 3) trackVacuumAddPaymentInfo(cartRef.current.total, cartRef.current.bump_ids);
    }, [step, screen]);
    useEffect(() => clearCheckoutInProgress, []);

    useEffect(() => {
        if (screen === 'form') saveCheckoutDraft({ checkoutId, contact, address, bumps, step, shippingCode, payMethod });
    }, [checkoutId, contact, address, bumps, step, shippingCode, payMethod, screen]);

    const goToThanks = useCallback(
        (id: string) => {
            clearCheckoutDraft();
            navigate(`/maquina-de-vacuo/obrigado?c=${encodeURIComponent(id)}`, { replace: true });
        },
        [navigate]
    );

    // O que aconteceu com o checkout enquanto a pessoa estava fora: o Pix pode ter sido pago no banco.
    useEffect(() => {
        const id = draft?.checkoutId;
        if (!id) return;
        let cancelled = false;
        vacuumApi
            .status(id)
            .then((status) => {
                if (cancelled) return;
                if (status.httpStatus === 404) {
                    setCheckoutId(null);
                    setStep(1);
                } else if (status.stage === 'paid') {
                    goToThanks(id);
                } else if (status.stage === 'pix_pending' && status.combo_pix_amount && status.pix) {
                    // Cartões já reservados, falta o Pix da parte: volta direto para o QR Code.
                    setPayMethod('combo');
                    setComboPixAmount(status.combo_pix_amount);
                    setPix(status.pix);
                    setPixState('ready');
                    setStep(3);
                } else if (status.stage === 'pix_pending') {
                    setPayMethod('pix');
                    setStep(3);
                } else if (status.stage === 'review') {
                    setScreen('review');
                }
            })
            .catch(() => {
                /* sem rede agora: segue com o que estava guardado */
            });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const submitContact = async (event: React.FormEvent) => {
        event.preventDefault();
        const errors: Record<string, string> = {};
        if (contact.name.trim().split(/\s+/).length < 2) errors.name = 'Informe nome e sobrenome.';
        if (!normalizeBrPhone(contact.phone)) errors.phone = 'WhatsApp com DDD, por favor.';
        if (!isValidEmail(contact.email)) errors.email = 'Confira o e-mail.';
        setFieldErrors(errors);
        if (Object.keys(errors).length) {
            trackCheckoutProblem('contact_invalid', Object.keys(errors).join(','));
            return;
        }

        setBusy(true);
        setError(null);
        try {
            const result = await vacuumApi.lead({ ...contact, source: 'checkout', tracking: { ...getLeadTrackingFields(), ...getMetaBrowserIds() } as Record<string, string> });
            if (!result.checkout_id) throw new Error(result.error || 'Não foi possível continuar.');
            setCheckoutId(result.checkout_id);
            // Os adicionais foram escolhidos no carrinho, antes de existir o checkout: o vendedor precisa vê-los.
            if (bumps.length) void vacuumApi.save({ checkout_id: result.checkout_id, bumps }).catch(() => undefined);
            identifyVacuumBuyer(contact);
            trackVacuumLead(offer.price);
            if (!isVacuumTest()) pushLead({
                funnel: FUNNEL,
                item_name: VACUUM_ITEM_NAME,
                method: 'checkout',
                lead_id: result.lead_id,
                value: offer.price,
                currency: 'BRL',
                user: { name: contact.name, email: contact.email, phone: contact.phone },
            });
            setStep(2);
        } catch (err) {
            trackCheckoutProblem('contact_failed', err instanceof Error ? err.message : undefined);
            setError(err instanceof Error ? err.message : 'Não foi possível continuar.');
        } finally {
            setBusy(false);
        }
    };

    // CEP completo preenche o endereço, venha ele da página, do carrinho ou da entrega.
    useEffect(() => {
        if (cepDigits.length !== 8) return;
        let cancelled = false;
        fetch(`https://viacep.com.br/ws/${cepDigits}/json/`)
            .then((res) => res.json())
            .then((data) => {
                if (cancelled || !data || data.erro) return;
                setAddress((prev) => ({
                    ...prev,
                    street: data.logradouro || prev.street,
                    neighborhood: data.bairro || prev.neighborhood,
                    city: data.localidade || prev.city,
                    state: data.uf || prev.state,
                }));
            })
            .catch(() => {
                /* CEP fora do ar: o cliente preenche à mão */
            });
        return () => {
            cancelled = true;
        };
    }, [cepDigits]);

    const submitAddress = async (event: React.FormEvent) => {
        event.preventDefault();
        const errors: Record<string, string> = {};
        if (!documentType(doc)) errors.doc = 'CPF ou CNPJ inválido.';
        if (cepDigits.length !== 8) errors.cep = 'CEP inválido.';
        if (!address.street.trim()) errors.street = 'Informe a rua.';
        if (!address.number.trim()) errors.number = 'Informe o número.';
        if (!address.city.trim()) errors.city = 'Informe a cidade.';
        if (address.state.trim().length !== 2) errors.state = 'UF com 2 letras.';
        setFieldErrors(errors);
        if (Object.keys(errors).length) {
            trackCheckoutProblem('address_invalid', Object.keys(errors).join(','));
            return;
        }
        if (!checkoutId) {
            // Antes o botão não fazia nada aqui, e a pessoa ficava presa sem saber por quê.
            trackCheckoutProblem('address_no_checkout');
            setError('Confira seus dados para continuar.');
            setStep(1);
            return;
        }

        setBusy(true);
        setError(null);
        const saved = await vacuumApi.save({ checkout_id: checkoutId, stage: 'payment', document: doc, address }).catch(() => null);
        setBusy(false);
        if (!saved?.ok) {
            trackCheckoutProblem('save_failed', saved?.error);
            setError(saved?.error || 'Não foi possível salvar. Tente de novo.');
            return;
        }
        identifyVacuumBuyer({ ...contact, city: address.city, state: address.state, cep: address.cep });
        setStep(3);
    };

    const toggleBump = (id: string) => {
        setBumps((prev) => {
            const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
            if (checkoutId) void vacuumApi.save({ checkout_id: checkoutId, bumps: next }).catch(() => undefined);
            return next;
        });
    };

    const handlePaySubmit = useCallback(
        async (formData: unknown) => {
            const id = checkoutIdRef.current;
            if (!id) throw new Error('Checkout não encontrado.');
            setError(null);
            const current = cartRef.current;
            const result = await vacuumApi
                .pay({
                    checkout_id: id,
                    bumps: current.bump_ids,
                    shipping_service: shippingCodeRef.current,
                    expected_total: current.total,
                    attempt_key: crypto.randomUUID(),
                    form_data: formData,
                })
                .catch((err) => {
                    trackCheckoutProblem('card_failed', err instanceof Error ? err.message : undefined);
                    throw err;
                });

            if (result.stage === 'paid') {
                goToThanks(id);
                return;
            }
            if (result.stage === 'review') {
                setScreen('review');
                return;
            }
            if (result.code === 'price_changed') {
                onOfferChanged();
                setQuoteNonce((value) => value + 1);
            }
            trackCheckoutProblem('card_rejected', result.code || result.message || result.error);
            setError(result.message || result.error || 'O pagamento não foi aprovado. Tente de novo ou chame um vendedor.');
            throw new Error('rejected');
        },
        [goToThanks, onOfferChanged]
    );

    // Pix: escolheu, o QR Code aparece aqui mesmo. Só gera outro se o valor mudar ou o código vencer.
    const wantsPix = step === 3 && screen === 'form' && payMethod === 'pix' && quote !== null;
    useEffect(() => {
        const id = checkoutIdRef.current;
        if (!wantsPix || !id) return;
        const total = cart.pix_total;
        const issued = pixIssued.current;
        if (issued && issued.total === total && issued.nonce === pixNonce) return;
        let cancelled = false;
        setPixState('loading');
        setError(null);
        vacuumApi
            .pay({
                checkout_id: id,
                bumps: cart.bump_ids,
                shipping_service: shippingCodeRef.current,
                expected_total: total,
                attempt_key: `pix-${Math.round(total * 100)}-${pixNonce}`,
                form_data: { payment_method_id: 'pix' },
            })
            .then((result) => {
                if (cancelled) return;
                if (result.stage === 'paid') {
                    goToThanks(id);
                } else if (result.stage === 'pix_pending' && result.pix) {
                    pixIssued.current = { total, nonce: pixNonce };
                    setPix(result.pix);
                    setPixState('ready');
                } else if (result.stage === 'review') {
                    setScreen('review');
                } else {
                    if (result.code === 'price_changed') {
                        onOfferChanged();
                        setQuoteNonce((value) => value + 1);
                    }
                    trackCheckoutProblem('pix_failed', result.code || result.message || result.error);
                    setPix(null);
                    setPixState('failed');
                    setError(result.message || result.error || 'Não foi possível gerar o Pix. Tente de novo ou chame um vendedor.');
                }
            })
            .catch((err) => {
                if (cancelled) return;
                trackCheckoutProblem('pix_failed', err instanceof Error ? err.message : undefined);
                setPix(null);
                setPixState('failed');
                setError('Não foi possível gerar o Pix. Tente de novo ou chame um vendedor.');
            });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [wantsPix, cart.pix_total, pixNonce]);

    // Frete: cotado assim que o CEP fecha, em qualquer etapa, e de novo se os adicionais mudarem o peso.
    useEffect(() => {
        if (cepDigits.length !== 8) {
            setQuote(null);
            setShippingCode(null);
            return;
        }
        let cancelled = false;
        vacuumApi
            .shipping({ cep: cepDigits, bumps })
            .then((result) => {
                if (cancelled) return;
                if (!result.mode) trackCheckoutProblem('shipping_failed', result.error);
                const next: VacuumShippingQuote = result.mode ? { mode: result.mode, options: result.options || [] } : { mode: 'combine', options: [] };
                setQuote(next);
                // Mantém a escolha da pessoa; sem escolha válida, entra a opção mais barata.
                setShippingCode((current) =>
                    next.mode !== 'quoted' ? null : next.options.some((item) => item.code === current) ? current : next.options[0].code
                );
            })
            .catch((err) => {
                if (!cancelled) {
                    trackCheckoutProblem('shipping_failed', err instanceof Error ? err.message : undefined);
                    setQuote({ mode: 'combine', options: [] });
                    setShippingCode(null);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [cepDigits, bumps, quoteNonce]);

    // Saiu do carrinho é quem pretende pagar: só então vale gastar dados com o Mercado Pago.
    const leftCart = step > 0;
    useEffect(() => {
        if (leftCart && offer.mp_public_key) warmUpMercadoPago();
    }, [leftCart, offer.mp_public_key]);

    // Payment Brick: o cartão é digitado nos campos do Mercado Pago, nunca passa pelo nosso servidor.
    // Só abre com o frete resolvido, para o total já nascer certo.
    // No pagamento combinado o formulário é outro, um cartão por vez: dois formulários do Mercado Pago abertos se atrapalham.
    const showBrick = step === 3 && screen === 'form' && quote !== null && payMethod !== 'combo';
    useEffect(() => {
        if (!showBrick) return;
        if (!offer.mp_public_key) {
            trackCheckoutProblem('brick_failed', 'sem chave do Mercado Pago');
            return;
        }
        let cancelled = false;
        setBrickState('loading');
        const slowTimer = window.setTimeout(() => trackCheckoutProblem('brick_slow'), BRICK_SLOW_MS);
        (async () => {
            try {
                await loadMercadoPagoSdk();
                if (cancelled || !window.MercadoPago) return;
                const [firstName, ...rest] = contact.name.trim().split(/\s+/);
                const docKind = documentType(doc);
                const mp = new window.MercadoPago(offer.mp_public_key as string, { locale: 'pt-BR' });
                const controller = await mp.bricks().create('payment', BRICK_CONTAINER, {
                    initialization: {
                        amount: cartRef.current.total,
                        payer: {
                            email: contact.email,
                            firstName,
                            lastName: rest.join(' '),
                            entityType: docKind === 'CNPJ' ? 'association' : 'individual',
                            ...(docKind ? { identification: { type: docKind, number: doc.replace(/\D/g, '') } } : {}),
                        },
                    },
                    customization: {
                        visual: {
                            style: {
                                theme: 'default',
                                customVariables: { baseColor: '#e60000', buttonTextColor: '#ffffff', borderRadiusMedium: '2px', borderRadiusLarge: '2px' },
                            },
                            // A escolha entre cartão e Pix já foi feita acima: aqui o formulário abre direto.
                            hideFormTitle: true,
                            defaultPaymentOption: { creditCardForm: true },
                        },
                        // O Pix fica fora do Brick: lá ele pede e-mail e clique em Pagar antes de mostrar o QR Code.
                        // As parcelas também: o seletor do Brick só aparece depois do número do cartão, então
                        // a escolha é feita no nosso seletor, sempre visível, e entra no envio do pagamento.
                        paymentMethods: { creditCard: 'all', maxInstallments: 1 },
                    },
                    callbacks: {
                        onReady: () => {
                            window.clearTimeout(slowTimer);
                            if (!cancelled) setBrickState('ready');
                        },
                        onError: (brickError: { cause?: unknown; message?: unknown } | undefined) => {
                            console.error('[Vacuum] Brick:', brickError);
                            trackCheckoutProblem('brick_error', brickError?.cause ?? brickError?.message);
                        },
                        onSubmit: ({ formData }: { formData: Record<string, unknown> }) => handlePaySubmit({ ...formData, installments: installmentsRef.current }),
                    },
                });
                if (cancelled) {
                    controller.unmount();
                    return;
                }
                brickRef.current = controller;
            } catch (err) {
                console.error('[Vacuum] Não foi possível abrir o pagamento:', err);
                window.clearTimeout(slowTimer);
                trackCheckoutProblem('brick_failed', err instanceof Error ? err.message : undefined);
                if (!cancelled) setBrickState('failed');
            }
        })();
        return () => {
            cancelled = true;
            window.clearTimeout(slowTimer);
            brickRef.current?.unmount();
            brickRef.current = null;
        };
        // O total entra pelo update abaixo: recriar o Brick apagaria o cartão já digitado.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showBrick, offer.mp_public_key]);

    useEffect(() => {
        brickRef.current?.update?.({ amount: cart.total });
    }, [cart.total]);

    // Pix aberto e análise: acompanha até confirmar. A consulta também cobre webhook atrasado.
    const watchingPayment = screen === 'review' || pix !== null;
    useEffect(() => {
        if (!watchingPayment || !checkoutId) return;
        const timer = window.setInterval(async () => {
            const status = await vacuumApi.status(checkoutId).catch(() => null);
            if (!status) return;
            if (status.stage === 'paid') {
                window.clearInterval(timer);
                goToThanks(checkoutId);
            } else if (status.stage === 'rejected' || status.stage === 'expired') {
                window.clearInterval(timer);
                setScreen('form');
                setPix(null);
                setPixState('failed');
                setComboPixAmount(null);
                pixIssued.current = null;
                setError(status.stage === 'expired' ? 'O Pix venceu e nada foi cobrado. Escolha a forma de pagamento de novo para garantir sua máquina.' : status.message || 'O pagamento não foi aprovado.');
            }
        }, 5000);
        return () => window.clearInterval(timer);
    }, [watchingPayment, checkoutId, goToThanks]);

    const copyPix = async () => {
        if (!pix?.qr_code) return;
        try {
            await navigator.clipboard.writeText(pix.qr_code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2500);
        } catch {
            /* navegador sem permissão: o código continua visível para copiar à mão */
        }
    };


    const onComboPaid = useCallback(() => {
        if (checkoutIdRef.current) goToThanks(checkoutIdRef.current);
    }, [goToThanks]);
    const onComboReview = useCallback(() => setScreen('review'), []);
    const onComboPix = useCallback((nextPix: VacuumPix, amount: number) => {
        setError(null);
        pixIssued.current = null;
        setComboPixAmount(amount);
        setPix(nextPix);
        setPixState('ready');
    }, []);
    const onComboFailed = useCallback(
        (message: string, code?: string) => {
            trackCheckoutProblem('combo_failed', code || message);
            if (code === 'price_changed') {
                onOfferChanged();
                setQuoteNonce((value) => value + 1);
            }
            setError(message);
            scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        },
        [onOfferChanged]
    );

    /** QR Code do Pix pronto: do pedido inteiro ou da parte de uma combinação. */
    const renderPixReady = (amount: number, note?: React.ReactNode) =>
        pix && (

                                            <div className="grid items-center gap-5 border border-[var(--vp-line)] p-4 sm:grid-cols-[250px_1fr]">
                                                {pix.qr_code_base64 && (
                                                    <img src={`data:image/png;base64,${pix.qr_code_base64}`} alt="QR Code do Pix" width={250} height={250} className="mx-auto border border-[var(--vp-line)] bg-white p-2" />
                                                )}
                                                <div className="space-y-3">
                                                    <p className="vp-num text-lg font-bold">Pague {formatBRL(amount)} no Pix</p>
{note}
                                                    <p className="flex items-start gap-2 bg-[#fff1f0] p-3 text-sm font-semibold vp-red" role="status">
                                                        <Timer size={18} className="shrink-0" aria-hidden />
                                                        {pixLeft && pixLeft.total > 0 ? `O código vale por mais ${pixTimeLeft(pixLeft)}. Esta tela confirma sozinha quando o pagamento cair.` : 'Este código venceu.'}
                                                    </p>
                                                    <p className="text-sm vp-muted">Abra o aplicativo do seu banco e escaneie o QR Code, ou copie o código. Também enviamos o código para {contact.email}.</p>
                                                    {pix?.qr_code && (
                                                        <>
                                                            <textarea readOnly value={pix?.qr_code} rows={2} aria-label="Código Pix copia e cola" className="vp-input !h-auto p-3 text-xs" />
                                                            <button type="button" className="vp-btn w-full" onClick={copyPix}>
                                                                {copied ? <><Check size={20} aria-hidden /> Código copiado</> : <><Copy size={20} aria-hidden /> Copiar código Pix</>}
                                                            </button>
                                                        </>
                                                    )}
                                                </div>
                                            </div>
        );

    const sellerLink = whatsappLink(
        offer.whatsapp,
        `Oi! Estou comprando a Vacuum Pump Standard${offer.normal_page ? '' : ' na Black Friday'} e preciso de ajuda para concluir o pagamento.`
    );
    const ending = offer.phase === 'presale' ? timeParts(offer.ends_at, now) : null;
    const pixLeft = pix?.expires_at ? timeParts(pix.expires_at, now) : null;
    const currentStep = screen === 'form' ? step : STEPS.length - 1;

    const selectedBumps = offer.bumps.filter((bump) => bumps.includes(bump.id));
    const machineSaving = offer.compare_at ? offer.compare_at - offer.price : 0;
    const bumpSaving = selectedBumps.reduce((sum, bump) => sum + (bump.anchor ? bump.anchor - bump.price : 0), 0);
    const saving = machineSaving + bumpSaving;

    const shippingLabel = selectedOption
        ? formatBRL(selectedOption.price)
        : quote?.mode === 'free'
            ? 'Grátis'
            : quote?.mode === 'combine'
                ? 'A combinar'
                : cepDigits.length === 8
                    ? 'Calculando…'
                    : 'Informe o CEP';

    const goBack = () => {
        setError(null);
        if (step === 0) closeCheckout();
        else setStep((step - 1) as Step);
    };

    const primaryAction = (className = '') => {
        if (screen !== 'form') return null;
        const shared = { className: `vp-btn w-full ${className}`, disabled: busy };
        // `key` própria em cada etapa: sem ela, o React reaproveita o mesmo botão e o transforma em
        // "submit" no meio do clique. O navegador então enviava o formulário vazio da etapa seguinte,
        // que já abria com todos os campos em vermelho.
        if (step === 0) return <button key="cart" type="button" {...shared} onClick={() => setStep(1)} data-track="vacuum_cart_continue" data-track-category="Vacuum Pump">Continuar</button>;
        if (step === 1) return <button key="contact" type="submit" form={FORM_CONTACT} {...shared}>{busy ? 'Salvando…' : 'Continuar para a entrega'}</button>;
        if (step === 2) return <button key="delivery" type="submit" form={FORM_DELIVERY} {...shared}>{busy ? 'Salvando…' : 'Continuar para o pagamento'}</button>;
        return null;
    };

    const shippingOptions = (
        <div className="space-y-2 text-sm" role="radiogroup" aria-label="Forma de envio">
            {!quote && cepDigits.length === 8 && <p role="status" className="vp-muted">Calculando o frete para o seu CEP…</p>}
            {quote?.mode === 'free' && (
                <div className="vp-option vp-option-on">
                    <Check size={18} className="shrink-0 vp-green" aria-hidden />
                    <span className="flex-1"><b>Frete grátis</b> <span className="vp-muted">para o estado de São Paulo</span></span>
                    <b className="vp-green">Grátis</b>
                </div>
            )}
            {quote?.mode === 'combine' && (
                <div className="vp-option vp-option-on">
                    <Truck size={18} className="shrink-0" aria-hidden />
                    <span className="flex-1"><b>Frete a combinar</b> <span className="vp-muted">no WhatsApp, logo após a compra</span></span>
                </div>
            )}
            {quote?.mode === 'quoted' && quote.options.map((option) => (
                <label key={option.code} className={`vp-option ${option.code === shippingCode ? 'vp-option-on' : ''}`}>
                    <input type="radio" name="vp-shipping" className="h-5 w-5 accent-[var(--vp-red)]" checked={option.code === shippingCode} onChange={() => setShippingCode(option.code)} />
                    <span className="flex-1"><b>{option.name}</b>{option.days > 0 && <span className="vp-muted"> · {option.days} {option.days === 1 ? 'dia útil' : 'dias úteis'} depois do envio</span>}</span>
                    <b className="vp-num">{formatBRL(option.price)}</b>
                </label>
            ))}
            {quote && <p className="text-sm"><b>{offer.delivery_text}</b></p>}
        </div>
    );

    return (
        <div ref={scrollRef} className="vp-root fixed inset-0 z-[100] overflow-y-auto" role="dialog" aria-modal="true" aria-label="Carrinho da Vacuum Pump">
            <header className="vp-dark sticky top-0 z-20">
                <div className="mx-auto flex max-w-[1120px] items-center justify-between gap-3 px-4 py-2">
                    <img src="/logo-wtech-branca.webp" alt="W-Tech" className="h-7 w-auto" />
                    <p className="flex items-center gap-1.5 text-sm font-semibold"><Lock size={15} aria-hidden /> <span className="hidden sm:inline">Compra segura com Mercado Pago</span><span className="sm:hidden">Compra segura</span></p>
                    <button type="button" onClick={closeCheckout} aria-label="Fechar o carrinho" className="grid h-10 w-10 place-items-center hover:bg-white/10"><X size={21} aria-hidden /></button>
                </div>
                <ol className="vp-steps mx-auto max-w-[1120px] overflow-hidden px-3 pb-2.5" aria-label="Etapas da compra">
                    {STEPS.map(({ label, Icon }, index) => {
                        const done = index < currentStep;
                        const on = index === currentStep;
                        const canReturn = done && screen === 'form';
                        return (
                            <React.Fragment key={label}>
                                {index > 0 && <li aria-hidden className={`vp-step-line ${index <= currentStep ? 'vp-step-line-on' : ''}`} />}
                                <li aria-current={on ? 'step' : undefined}>
                                    <button
                                        type="button"
                                        className={`vp-step ${on ? 'vp-step-on' : ''} ${done ? 'vp-step-done' : ''}`}
                                        disabled={!canReturn}
                                        onClick={() => canReturn && setStep(index as Step)}
                                    >
                                        <span className="vp-step-dot">{done ? <Check size={15} strokeWidth={3} aria-hidden /> : <Icon size={15} aria-hidden />}</span>
                                        <span className={on ? '' : 'hidden md:inline'}>{label}</span>
                                    </button>
                                </li>
                            </React.Fragment>
                        );
                    })}
                </ol>
            </header>

            <div className={`mx-auto grid max-w-[1120px] gap-4 px-3 py-4 sm:px-4 lg:grid-cols-[1fr_370px] lg:items-start ${screen === 'form' && step < 3 ? 'pb-32 lg:pb-8' : 'pb-8'}`}>
                {/* Resumo: fixo no computador, recolhido no celular */}
                <aside className="lg:sticky lg:top-[108px] lg:order-2">
                    <div className="vp-plate p-4 sm:p-5">
                        <button type="button" className="flex w-full items-center justify-between gap-3 text-left lg:hidden" aria-expanded={summaryOpen} onClick={() => setSummaryOpen(!summaryOpen)}>
                            <span className="font-bold">Resumo do pedido</span>
                            <span className="flex items-center gap-2 vp-num font-bold">{payingCombo ? formatBRL(comboTotal ?? cart.total) : `${summaryInstallments}x de ${formatBRL(installmentValue(summaryInstallments))}`} <ChevronDown size={18} className={summaryOpen ? 'rotate-180' : ''} aria-hidden /></span>
                        </button>
                        <h2 className="hidden font-bold lg:block">Resumo do pedido</h2>
                        <div className={`${summaryOpen ? 'mt-3 block' : 'hidden'} lg:mt-3 lg:block`}>
                            <div className="flex items-center gap-3 border-b border-[var(--vp-line)] pb-3">
                                <img src={VACUUM_IMAGES.square} alt="" width={56} height={56} className="h-14 w-14 shrink-0 object-contain" />
                                <p className="text-sm font-semibold leading-snug">{VACUUM_ITEM_NAME}<br /><span className="font-normal vp-muted">{offer.delivery_text}</span></p>
                            </div>
                            <dl className="mt-3 space-y-1.5 text-sm vp-num">
                                {offer.prepaid ? (
                                    <>
                                        {/* Condição com entrada no Pix: valor fechado do conjunto, menos a entrada já recebida. */}
                                        <div className="flex justify-between gap-3"><dt className="vp-muted">Máquina + 2 kits</dt><dd>{formatBRL(Math.round((offer.price + offer.prepaid) * 100) / 100)}</dd></div>
                                        <div className="flex justify-between gap-3 vp-green"><dt>Entrada no Pix (já paga)</dt><dd className="font-semibold">- {formatBRL(offer.prepaid)}</dd></div>
                                    </>
                                ) : (
                                    <>
                                        <div className="flex justify-between gap-3"><dt className="vp-muted">Produto</dt><dd>{formatBRL(offer.compare_at ?? offer.price)}</dd></div>
                                        {machineSaving > 0 && <div className="flex justify-between gap-3 vp-green"><dt>Desconto Black Friday</dt><dd className="font-semibold">- {formatBRL(machineSaving)}</dd></div>}
                                    </>
                                )}
                                {selectedBumps.map((bump) => (
                                    <div key={bump.id} className="flex justify-between gap-3">
                                        <dt className="min-w-0 vp-muted">{bump.name} <button type="button" className="vp-link text-xs" onClick={() => toggleBump(bump.id)} aria-label={`Remover ${bump.name}`}>remover</button></dt>
                                        <dd className="shrink-0">{formatBRL(bump.price)}</dd>
                                    </div>
                                ))}
                                {payingPix && <div className="flex justify-between gap-3 vp-green"><dt>Desconto Pix ({offer.pix_discount_pct}%)</dt><dd className="font-semibold">- {formatBRL(cart.pix_discount)}</dd></div>}
                                {comboDiscount > 0 && <div className="flex justify-between gap-3 vp-green"><dt>Desconto na parte em Pix</dt><dd className="font-semibold">- {formatBRL(comboDiscount)}</dd></div>}
                                <div className="flex justify-between gap-3"><dt className="vp-muted">Frete</dt><dd className={quote?.mode === 'free' ? 'font-semibold vp-green' : ''}>{shippingLabel}</dd></div>
                            </dl>
                        </div>
                        <div className="mt-3 border-t border-[var(--vp-line)] pt-3 vp-num">
                            {payingPix ? (
                                <p className="vp-display text-right vp-red"><span className="mr-1 text-xl">Pix</span> <span className="text-4xl">{formatBRL(cart.pix_total)}</span></p>
                            ) : payingCombo ? (
                                <p className="vp-display text-right vp-red"><span className="mr-1 text-xl">Combinado</span> <span className="text-4xl">{formatBRL(comboTotal ?? cart.total)}</span></p>
                            ) : (
                                <>
                                    <p className="vp-display text-right vp-red"><span className="mr-1 text-xl">{summaryInstallments}x de</span> <span className="text-4xl">{formatBRL(installmentValue(summaryInstallments))}</span></p>
                                    {summaryInstallments > 1 && <p className="text-right text-sm font-semibold vp-green">sem juros</p>}
                                </>
                            )}
                            <div className="mt-1.5 flex items-baseline justify-between gap-3 text-sm">
                                <span className="font-bold">Total à vista</span>
                                <span className="text-right">
                                    {(saving > 0 || payingPix || comboDiscount > 0) && <s className="mr-2 text-xs vp-muted">{formatBRL(cart.total + saving)}</s>}
                                    <b>{formatBRL(payingPix ? cart.pix_total : cart.total - comboDiscount)}</b>
                                </span>
                            </div>
                            {(saving > 0 || payingPix || comboDiscount > 0) && <p className="mt-1 text-right text-sm font-semibold vp-green">Você economiza {formatBRL(saving + (payingPix ? cart.pix_discount : comboDiscount))}</p>}
                            {ending && ending.total > 0 && (
                                <p className="mt-2 flex items-center justify-end gap-1.5 text-xs font-semibold vp-red" role="timer"><Timer size={14} aria-hidden /> Preço sobe em {ending.days}d {String(ending.hours).padStart(2, '0')}h {String(ending.minutes).padStart(2, '0')}m {String(ending.seconds).padStart(2, '0')}s</p>
                            )}
                        </div>
                        <div className="mt-4 hidden space-y-2 lg:block">
                            {primaryAction()}
                            {screen === 'form' && <button type="button" className="vp-link block w-full text-center text-sm" onClick={goBack}>{step === 0 ? 'Voltar para a página' : 'Voltar'}</button>}
                        </div>
                        <ul className="mt-4 hidden space-y-1.5 border-t border-[var(--vp-line)] pt-3 text-xs vp-muted lg:block">
                            <li className="flex items-center gap-2"><Lock size={14} className="shrink-0 vp-green" aria-hidden /> Pagamento processado pelo Mercado Pago</li>
                            <li className="flex items-center gap-2"><ShieldCheck size={14} className="shrink-0 vp-green" aria-hidden /> Garantia de {offer.warranty_months} meses direto com o fabricante</li>
                            <li className="flex items-center gap-2"><RotateCcw size={14} className="shrink-0 vp-green" aria-hidden /> 7 dias para desistir depois de receber</li>
                        </ul>
                    </div>
                </aside>

                <main className="min-w-0 space-y-4 lg:order-1">
                    {error && (
                        <div role="alert" className="border-l-4 border-[var(--vp-red)] bg-[#fff1f0] p-3 text-sm">
                            <p>{error}</p>
                            <a href={sellerLink} target="_blank" rel="noreferrer" className="mt-1 inline-block font-semibold underline">
                                Sem limite em um cartão? Escolha "Vários cartões" acima ou chame um vendedor.
                            </a>
                        </div>
                    )}

                    {screen === 'form' && step === 0 && (
                        <>
                            <section className="vp-plate p-4 sm:p-5">
                                <h1 className="vp-display text-3xl">Seu carrinho</h1>
                                <div className="mt-3 flex gap-3 sm:gap-4">
                                    <div className="grid h-24 w-24 shrink-0 place-items-center bg-[var(--vp-plate-2)] sm:h-32 sm:w-32">
                                        <img src={VACUUM_IMAGES.square} alt="Vacuum Pump Standard" width={128} height={128} className="h-full w-full object-contain" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        {offer.compare_at && <span className="vp-off">Black Friday</span>}
                                        <h2 className="mt-1 font-bold leading-snug sm:text-lg">{VACUUM_ITEM_NAME}</h2>
                                        <p className="text-sm vp-muted">Máquina de vácuo · 220 V · 1 unidade</p>
                                        <p className="text-sm vp-muted">Vendido e entregue por W-Tech Brasil</p>
                                        <div className="mt-2 vp-num">
                                            {offer.compare_at && <s className="block text-xs vp-muted">{formatBRL(offer.compare_at)}</s>}
                                            <p className="vp-display vp-red"><span className="mr-1 text-lg">{offer.installments}x de</span> <span className="text-4xl">{formatBRL(offer.installment_value)}</span></p>
                                            <p className="text-sm"><span className="font-semibold vp-green">sem juros</span> ou {formatBRL(offer.price)} à vista</p>
                                        </div>
                                    </div>
                                </div>
                            </section>

                            <section className="vp-plate p-4 sm:p-5" aria-labelledby="vp-bumps">
                                <h2 id="vp-bumps" className="vp-display text-3xl">Aproveite e leve junto</h2>
                                <p className="text-sm vp-muted">Toque para adicionar. Entra na mesma parcela, sem juros.</p>
                                <div className="mt-3 space-y-2.5">
                                    {offer.bumps.map((bump) => {
                                        const selected = bumps.includes(bump.id);
                                        return (
                                            <label key={bump.id} className={`vp-bump ${selected ? 'vp-bump-on' : ''}`}>
                                                <input type="checkbox" className="sr-only" checked={selected} onChange={() => toggleBump(bump.id)} data-track={`vacuum_bump_${bump.id}`} data-track-category="Vacuum Pump" />
                                                <ComboImage items={[bump]} small />
                                                <span className="min-w-0">
                                                    <span className="block font-bold leading-snug">{bump.name}</span>
                                                    <span className="mt-0.5 block text-sm vp-muted">{bump.tagline}</span>
                                                    <span className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                                        <span className="vp-num">
                                                            <b className="block text-lg leading-tight vp-red">+ {offer.installments}x de {formatBRL(bump.installment_value)}</b>
                                                            <span className="block text-xs">
                                                                ou {bump.anchor && <s className="vp-muted">{formatBRL(bump.anchor)}</s>} {formatBRL(bump.price)} à vista
                                                            </span>
                                                        </span>
                                                        <span className="vp-bump-toggle">
                                                            {selected ? <><Check size={15} strokeWidth={3} aria-hidden /> Adicionado</> : <><Plus size={15} strokeWidth={3} aria-hidden /> Adicionar</>}
                                                        </span>
                                                    </span>
                                                    {bump.anchor && <span className="mt-1 block text-xs font-semibold vp-green">Esse preço é só comprando junto com a máquina.</span>}
                                                </span>
                                            </label>
                                        );
                                    })}
                                </div>
                            </section>

                            <section className="vp-plate p-4 sm:p-5">
                                <h2 className="flex items-center gap-2 font-bold"><Truck size={18} aria-hidden /> Calcule o frete</h2>
                                <label className="mt-2 block max-w-[220px]">
                                    <span className="sr-only">CEP</span>
                                    <input className="vp-input vp-num" inputMode="numeric" autoComplete="postal-code" placeholder="00000-000" value={address.cep} onChange={(e) => setAddress({ ...address, cep: maskCep(e.target.value) })} />
                                </label>
                                <div className="mt-2">{shippingOptions}</div>
                            </section>
                        </>
                    )}

                    {screen === 'form' && step === 1 && (
                        <form id={FORM_CONTACT} onSubmit={submitContact} noValidate className="vp-plate space-y-4 p-4 sm:p-5">
                            <div>
                                <h1 className="vp-display text-3xl">Seus dados</h1>
                                <p className="text-sm vp-muted">Para o pedido e para falar com você sobre a entrega.</p>
                            </div>
                            <Field label="Nome completo" error={fieldErrors.name}>
                                <input ref={firstField} className="vp-input" autoComplete="name" value={contact.name} aria-invalid={!!fieldErrors.name} onChange={(e) => setContact({ ...contact, name: e.target.value })} />
                            </Field>
                            <div className="grid gap-4 sm:grid-cols-2">
                                <Field label="WhatsApp com DDD" error={fieldErrors.phone}>
                                    <input className="vp-input vp-num" inputMode="tel" autoComplete="tel-national" placeholder="(11) 99999-9999" value={contact.phone} aria-invalid={!!fieldErrors.phone} onChange={(e) => setContact({ ...contact, phone: maskPhone(e.target.value) })} />
                                </Field>
                                <Field label="E-mail" error={fieldErrors.email}>
                                    <input className="vp-input" type="email" inputMode="email" autoComplete="email" value={contact.email} aria-invalid={!!fieldErrors.email} onChange={(e) => setContact({ ...contact, email: e.target.value })} />
                                </Field>
                            </div>
                            <p className="text-xs vp-muted">Usamos estes dados para o pedido e para falar com você sobre esta compra pelo WhatsApp e e-mail. Veja a <a className="underline" href="/privacidade" target="_blank" rel="noreferrer">política de privacidade</a>.</p>
                        </form>
                    )}

                    {screen === 'form' && step === 2 && (
                        <form id={FORM_DELIVERY} onSubmit={submitAddress} noValidate className="space-y-4">
                            <section className="vp-plate p-4 sm:p-5">
                                <h1 className="vp-display text-3xl">Endereço de entrega</h1>
                                <div className="mt-3 grid grid-cols-6 gap-3">
                                    <Field label="CEP" error={fieldErrors.cep} className="col-span-3 sm:col-span-2">
                                        <input className="vp-input vp-num" inputMode="numeric" autoComplete="postal-code" autoFocus={!address.cep} value={address.cep} aria-invalid={!!fieldErrors.cep} onChange={(e) => setAddress({ ...address, cep: maskCep(e.target.value) })} />
                                    </Field>
                                    <Field label="UF" error={fieldErrors.state} className="col-span-3 sm:col-span-1">
                                        <input className="vp-input uppercase" maxLength={2} autoComplete="address-level1" value={address.state} aria-invalid={!!fieldErrors.state} onChange={(e) => setAddress({ ...address, state: e.target.value.toUpperCase() })} />
                                    </Field>
                                    <Field label="Cidade" error={fieldErrors.city} className="col-span-6 sm:col-span-3">
                                        <input className="vp-input" autoComplete="address-level2" value={address.city} aria-invalid={!!fieldErrors.city} onChange={(e) => setAddress({ ...address, city: e.target.value })} />
                                    </Field>
                                    <Field label="Rua" error={fieldErrors.street} className="col-span-6 sm:col-span-4">
                                        <input className="vp-input" autoComplete="address-line1" value={address.street} aria-invalid={!!fieldErrors.street} onChange={(e) => setAddress({ ...address, street: e.target.value })} />
                                    </Field>
                                    <Field label="Número" error={fieldErrors.number} className="col-span-2">
                                        <input className="vp-input" value={address.number} aria-invalid={!!fieldErrors.number} onChange={(e) => setAddress({ ...address, number: e.target.value })} />
                                    </Field>
                                    <Field label="Complemento" className="col-span-4 sm:col-span-3">
                                        <input className="vp-input" autoComplete="address-line2" value={address.complement} onChange={(e) => setAddress({ ...address, complement: e.target.value })} />
                                    </Field>
                                    <Field label="Bairro" className="col-span-6 sm:col-span-3">
                                        <input className="vp-input" value={address.neighborhood} onChange={(e) => setAddress({ ...address, neighborhood: e.target.value })} />
                                    </Field>
                                </div>
                            </section>
                            <section className="vp-plate p-4 sm:p-5">
                                <h2 className="mb-2 font-bold">Forma de entrega</h2>
                                {cepDigits.length === 8 ? shippingOptions : <p className="text-sm vp-muted">Informe o CEP para ver as opções.</p>}
                            </section>
                            <section className="vp-plate p-4 sm:p-5">
                                <h2 className="mb-2 font-bold">Nota fiscal</h2>
                                <Field label="CPF ou CNPJ" error={fieldErrors.doc} className="max-w-[280px]">
                                    <input className="vp-input vp-num" inputMode="numeric" value={doc} aria-invalid={!!fieldErrors.doc} onChange={(e) => setDoc(maskDocument(e.target.value))} />
                                </Field>
                            </section>
                        </form>
                    )}

                    {screen === 'form' && step === 3 && (
                        <>
                            <section className="vp-plate grid gap-4 p-4 text-sm sm:grid-cols-2 sm:p-5">
                                <div>
                                    <p className="flex justify-between gap-3 font-bold">Seus dados <button type="button" className="vp-link font-normal" onClick={() => setStep(1)}>Alterar</button></p>
                                    <p className="mt-1 vp-muted">{contact.name}<br />{contact.phone}<br />{contact.email}</p>
                                </div>
                                <div>
                                    <p className="flex justify-between gap-3 font-bold">Entrega <button type="button" className="vp-link font-normal" onClick={() => setStep(2)}>Alterar</button></p>
                                    <p className="mt-1 vp-muted">{address.street}, {address.number}{address.complement ? ` · ${address.complement}` : ''}<br />{address.city}/{address.state} · CEP {address.cep}<br /><b className="text-[var(--vp-text)]">{offer.delivery_text}</b></p>
                                </div>
                            </section>
                            <section className="vp-plate p-4 sm:p-5">
                                <h1 className="vp-display text-3xl">Forma de pagamento</h1>
                                {offer.card_only ? (
                                    <p className="mb-3 text-sm vp-muted">{offer.prepaid ? `Entrada de ${formatBRL(offer.prepaid)} no Pix já recebida. ` : ''}Saldo no cartão de crédito em até {offer.installments}x sem juros.</p>
                                ) : (
                                    <p className="mb-3 text-sm vp-muted">Cartão em até {offer.installments}x sem juros, Pix{cart.pix_discount > 0 ? ` com ${offer.pix_discount_pct}% de desconto` : ''}, ou dividido entre Pix e até 3 cartões.</p>
                                )}
                                <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Forma de pagamento">
                                    <label className={`vp-option ${payMethod === 'card' ? 'vp-option-on' : ''}`}>
                                        <input type="radio" name="vp-pay" className="h-5 w-5 accent-[var(--vp-red)]" checked={payMethod === 'card'} onChange={() => setPayMethod('card')} data-track="vacuum_pay_card" data-track-category="Vacuum Pump" />
                                        <CreditCard size={20} className="shrink-0" aria-hidden />
                                        <span className="flex-1 vp-num"><b>Cartão de crédito</b><span className="block text-sm vp-muted">Em até {maxInstallments}x de {formatBRL(installmentValue(maxInstallments))}{maxInstallments > 1 ? ' sem juros' : ''}</span></span>
                                    </label>
                                    {!offer.card_only && (
                                    <>
                                    <label className={`vp-option ${payMethod === 'pix' ? 'vp-option-on' : ''}`}>
                                        <input type="radio" name="vp-pay" className="h-5 w-5 accent-[var(--vp-red)]" checked={payMethod === 'pix'} onChange={() => setPayMethod('pix')} data-track="vacuum_pay_pix" data-track-category="Vacuum Pump" />
                                        <QrCode size={20} className="shrink-0" aria-hidden />
                                        <span className="flex-1 vp-num"><b>Pix</b>{cart.pix_discount > 0 && <span className="vp-off ml-1.5 !text-xs">-{offer.pix_discount_pct}%</span>}<span className="block text-sm vp-muted">{formatBRL(cart.pix_total)} à vista, QR Code aqui na tela</span></span>
                                    </label>
                                    <label className={`vp-option sm:col-span-2 ${payMethod === 'combo' ? 'vp-option-on' : ''}`}>
                                        <input type="radio" name="vp-pay" className="h-5 w-5 accent-[var(--vp-red)]" checked={payMethod === 'combo'} onChange={() => setPayMethod('combo')} data-track="vacuum_pay_combo" data-track-category="Vacuum Pump" />
                                        <Layers size={20} className="shrink-0" aria-hidden />
                                        <span className="flex-1"><b>Vários cartões ou Pix + cartão</b><span className="block text-sm vp-muted">Divida entre até 3 cartões, com ou sem uma parte no Pix (com desconto)</span></span>
                                    </label>
                                    </>
                                    )}
                                </div>

                                {/* O cartão fica montado: voltar do Pix não apaga o que a pessoa já digitou. */}
                                <div className={`mt-4 ${payMethod === 'card' ? '' : 'hidden'}`}>
                                    <label className="mb-3 block">
                                        <span className="vp-field-label">Em quantas vezes?</span>
                                        <select
                                            className="vp-input vp-num"
                                            value={installmentsChoice}
                                            onChange={(event) => setChosenInstallments(Number(event.target.value))}
                                            data-track="vacuum_pay_installments"
                                            data-track-category="Vacuum Pump"
                                        >
                                            {Array.from({ length: maxInstallments }, (_, index) => maxInstallments - index).map((count) => (
                                                <option key={count} value={count}>
                                                    {count === 1 ? `1x de ${formatBRL(cart.total)}` : `${count}x de ${formatBRL(installmentValue(count))} sem juros`}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    {!offer.mp_public_key || brickState === 'failed' ? (
                                        <div className="border border-[var(--vp-line)] p-4 text-sm">
                                            <p className="mb-3">O pagamento com cartão não abriu agora. Você pode pagar no Pix ou chamar um vendedor, nas mesmas condições.</p>
                                            <a className="vp-btn w-full" href={sellerLink} target="_blank" rel="noreferrer">Chamar um vendedor</a>
                                        </div>
                                    ) : (
                                        <>
                                            {(brickState === 'loading' || !quote) && <p className="text-sm vp-muted" role="status">Abrindo o pagamento seguro…</p>}
                                            <div id={BRICK_CONTAINER} />
                                        </>
                                    )}
                                </div>

                                {payMethod === 'pix' && (
                                    <div className="mt-4">
                                        {pixState === 'loading' && <p className="p-6 text-center text-sm vp-muted" role="status">Gerando o seu QR Code do Pix…</p>}
                                        {pixState === 'failed' && (
                                            <div className="border border-[var(--vp-line)] p-4 text-sm">
                                                <p className="mb-3">O código Pix não foi gerado. Tente de novo ou chame um vendedor, nas mesmas condições.</p>
                                                <div className="grid gap-2 sm:grid-cols-2">
                                                    <button type="button" className="vp-btn w-full" onClick={() => setPixNonce((value) => value + 1)}><RotateCcw size={18} aria-hidden /> Gerar novo código</button>
                                                    <a className="vp-btn vp-btn-ghost w-full" href={sellerLink} target="_blank" rel="noreferrer">Chamar um vendedor</a>
                                                </div>
                                            </div>
                                        )}
                                        {pixState === 'ready' && pix && renderPixReady(cart.pix_total)}
                                    </div>
                                )}
                                {payMethod === 'combo' && (
                                    pix && comboPixAmount ? (
                                        <div className="mt-4">
                                            {renderPixReady(
                                                comboPixAmount,
                                                <p className="flex items-start gap-2 text-sm"><Lock size={16} className="mt-0.5 shrink-0 vp-green" aria-hidden /> Seus cartões estão reservados. A cobrança deles só sai quando este Pix for pago; se o Pix vencer, as reservas são desfeitas e nada fica cobrado.</p>
                                            )}
                                        </div>
                                    ) : (
                                        <VacuumComboPayment
                                            offer={offer}
                                            cart={cart}
                                            contact={contact}
                                            doc={doc}
                                            checkoutId={checkoutId}
                                            shippingCode={selectedOption?.code ?? null}
                                            onPaid={onComboPaid}
                                            onReview={onComboReview}
                                            onPix={onComboPix}
                                            onFailed={onComboFailed}
                                            onTotalChange={setComboTotal}
                                        />
                                    )
                                )}
                                <p className="mt-3 text-xs vp-muted">Ao pagar, você concorda com os <a className="underline" href="/termos" target="_blank" rel="noreferrer">Termos</a> e a <a className="underline" href="/privacidade" target="_blank" rel="noreferrer">Política de privacidade</a>. Os dados do cartão são digitados direto no Mercado Pago.</p>
                            </section>
                            <button type="button" className="vp-link text-sm lg:hidden" onClick={goBack}>Voltar</button>
                        </>
                    )}

                    {screen === 'review' && (
                        <section className="vp-plate p-6 text-center" role="status">
                            <h1 className="vp-display text-4xl">Pagamento em análise</h1>
                            <p className="mx-auto mt-3 max-w-md vp-muted">O Mercado Pago está confirmando seu pagamento. Pode levar alguns minutos. Esta tela atualiza sozinha e você também recebe a confirmação por e-mail.</p>
                        </section>
                    )}

                    {offer.legal_line && <p className="px-1 text-xs vp-muted">{offer.legal_line}</p>}
                </main>
            </div>

            {/* Continuar sempre à mão no celular */}
            {screen === 'form' && step < 3 && (
                <div className="fixed inset-x-0 bottom-0 z-20 border-t border-[var(--vp-line)] bg-white p-3 lg:hidden">
                    <div className="mb-2 flex items-baseline justify-between gap-3 vp-num">
                        <button type="button" className="vp-link text-sm" onClick={goBack}>Voltar</button>
                        <span className="text-right text-sm"><b className="text-base vp-red">{offer.installments}x de {formatBRL(cart.installment_value)}</b> ou {formatBRL(cart.pix_total)}{cart.pix_discount > 0 ? ' no Pix' : ''}</span>
                    </div>
                    {primaryAction('!min-h-[52px]')}
                </div>
            )}
        </div>
    );
};

export default VacuumCheckout;
