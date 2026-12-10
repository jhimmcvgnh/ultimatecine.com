const crypto = require('crypto');

const UPGRADE_100_CUTOFF_MS = Date.parse('2026-12-10T03:30:00.000Z');
const LEGACY_TEN_CUTOFF_MS = Date.parse('2026-11-15T06:00:00.000Z');
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const SYS_USER_PREFIX = '__sys_refuser:';
const SYS_CODE_PREFIX = '__sys_refcode:';
const SYS_DEV_PREFIX = '__sys_refdev:';
const SYS_PIXMETA_PREFIX = '__sys_pixmeta:';

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function isRealEmail(value) {
    const clean = normalizeEmail(value);
    return Boolean(clean && !clean.startsWith('__sys_') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean));
}

function canonicalizeCodeKey(raw) {
    const cleaned = String(raw || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
    return cleaned.length >= 4 ? cleaned : '';
}

function formatDisplayCode(raw) {
    const key = canonicalizeCodeKey(raw);
    if (!key) return '';
    if (key.startsWith('CINE') && key.length > 4) {
        return `CINE-${key.slice(4)}`;
    }
    return key;
}

function generateCandidateCodeKey() {
    let suffix = '';
    const bytes = crypto.randomBytes(5);
    for (let i = 0; i < 5; i += 1) {
        suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    return `CINE${suffix}`;
}

function formatBrl(amount, fallback = 100) {
    const num = Number(amount);
    const valid = Number.isFinite(num) ? num : fallback;
    return `R$ ${valid.toFixed(2).replace('.', ',')}`;
}

function parseJsonSafe(raw) {
    if (!raw || typeof raw !== 'string') return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
        return null;
    }
}

function encodeMetaToken(obj) {
    try {
        return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
    } catch (e) {
        return '';
    }
}

function decodeMetaTokenFromUrl(ticketUrl) {
    const str = String(ticketUrl || '');
    const match = str.match(/[#&]refmeta=([A-Za-z0-9_-]+)/);
    if (!match) return null;
    try {
        return parseJsonSafe(Buffer.from(match[1], 'base64url').toString('utf8'));
    } catch (e) {
        return null;
    }
}

function isPlaceholderUser(row) {
    const email = String(row?.email || '');
    return email.startsWith('__sys_');
}

function createReferralService({ supaRest, getPlanConfig, findDeviceTrialEntitlement }) {
    let nativeSchemaCache = { checkedAt: 0, available: false };

    async function hasNativeSchema() {
        const now = Date.now();
        const ttl = nativeSchemaCache.available ? 10 * 60 * 1000 : 60 * 1000;
        if (nativeSchemaCache.checkedAt > 0 && now - nativeSchemaCache.checkedAt < ttl) {
            return nativeSchemaCache.available;
        }
        try {
            const [entProbe, redProbe] = await Promise.all([
                supaRest('user_entitlements?select=referral_code,vip_unlocked&limit=1'),
                supaRest('referral_redemptions?select=id&limit=1')
            ]);
            const ok = entProbe?.status === 200 && redProbe?.status === 200;
            nativeSchemaCache = { checkedAt: now, available: ok };
            return ok;
        } catch (e) {
            nativeSchemaCache = { checkedAt: now, available: false };
            return false;
        }
    }

    async function getSysRow(sysKey) {
        const res = await supaRest(
            `user_entitlements?select=email,payer_name,last_mp_payment_id,amount,plan_id,updated_at&email=eq.${encodeURIComponent(sysKey)}&limit=1`
        ).catch(() => null);
        return (Array.isArray(res?.data) && res.data[0]) || null;
    }

    async function upsertSysRow(sysKey, planId, { payerName = null, marker = null, amount = 0 } = {}) {
        const now = new Date().toISOString();
        return supaRest('user_entitlements?on_conflict=email', 'POST', {
            email: sysKey,
            plan_id: planId,
            amount: Number(amount || 0),
            status: 'revoked',
            payer_name: payerName,
            last_mp_payment_id: marker,
            updated_at: now
        }, { Prefer: 'resolution=merge-duplicates' });
    }

    function normalizeState(rawState, entRow = null) {
        const cfg = getPlanConfig();
        const s = rawState || {};
        const entDiscount = Number(entRow?.discount_percent || 0);
        const sDiscount = Number(s.discountPercent || 0);
        const discountPercent = Math.max(entDiscount, sDiscount, 0);
        const usesCount = Math.max(Number(entRow?.referral_uses_count || 0), Number(s.usesCount || 0), 0);
        const referredByCode = formatDisplayCode(entRow?.referred_by_code || s.referredByCode || '') || null;
        const referredByEmail = normalizeEmail(entRow?.referred_by_email || s.referredByEmail || '') || null;
        const vipUnlocked = Boolean(
            entRow?.vip_unlocked ||
            s.vipUnlocked ||
            discountPercent >= cfg.discountPercent ||
            usesCount > 0 ||
            referredByCode
        );
        const upsellUnlocked = Boolean(
            entRow?.upsell_unlocked ||
            s.upsellUnlocked ||
            discountPercent >= cfg.discountPercent ||
            usesCount > 0 ||
            referredByCode
        );
        const rawCode = entRow?.referral_code || s.referralCode || '';
        const referralCode = rawCode ? formatDisplayCode(rawCode) : null;
        const deviceHash = String(entRow?.device_hash || s.deviceHash || '').trim() || null;

        return {
            referralCode,
            referredByCode,
            referredByEmail,
            usesCount,
            discountPercent: discountPercent >= cfg.discountPercent ? cfg.discountPercent : 0,
            vipUnlocked,
            upsellUnlocked,
            deviceHash
        };
    }

    async function getUserReferralState(email, existingEnt = null) {
        const cleanEmail = normalizeEmail(email);
        if (!isRealEmail(cleanEmail)) {
            return normalizeState(null, null);
        }
        const native = await hasNativeSchema();
        const queries = [getSysRow(`${SYS_USER_PREFIX}${cleanEmail}`)];
        if (native && !existingEnt) {
            queries.push(
                supaRest(
                    `user_entitlements?select=email,status,plan_id,referral_code,referred_by_code,referred_by_email,referral_uses_count,discount_percent,vip_unlocked,upsell_unlocked,device_hash&email=eq.${encodeURIComponent(cleanEmail)}&limit=1`
                )
                    .then(r => (Array.isArray(r?.data) && r.data[0]) || null)
                    .catch(() => null)
            );
        }
        const [sysRow, fetchedNativeEnt] = await Promise.all(queries);
        const entRow = existingEnt || fetchedNativeEnt || null;
        const parsedSys = parseJsonSafe(sysRow?.payer_name);
        return normalizeState(parsedSys, entRow);
    }

    async function persistUserReferralState(email, nextState, existingEnt = null) {
        const cleanEmail = normalizeEmail(email);
        if (!isRealEmail(cleanEmail)) return nextState;
        const normalized = normalizeState(nextState, null);
        const writes = [
            upsertSysRow(`${SYS_USER_PREFIX}${cleanEmail}`, 'sys_referral_state', {
                payerName: JSON.stringify(normalized),
                marker: normalized.deviceHash || null,
                amount: normalized.usesCount || 0
            })
        ];

        const native = await hasNativeSchema();
        if (native) {
            let ent = existingEnt;
            if (!ent) {
                const entRes = await supaRest(
                    `user_entitlements?select=email,status,plan_id&email=eq.${encodeURIComponent(cleanEmail)}&limit=1`
                ).catch(() => null);
                ent = (Array.isArray(entRes?.data) && entRes.data[0]) || null;
            }
            if (ent && !isPlaceholderUser(ent)) {
                writes.push(
                    supaRest(`user_entitlements?email=eq.${encodeURIComponent(cleanEmail)}`, 'PATCH', {
                        referral_code: normalized.referralCode,
                        referred_by_code: normalized.referredByCode,
                        referred_by_email: normalized.referredByEmail,
                        referral_uses_count: normalized.usesCount,
                        discount_percent: normalized.discountPercent,
                        vip_unlocked: normalized.vipUnlocked,
                        upsell_unlocked: normalized.upsellUnlocked,
                        ...(normalized.deviceHash ? { device_hash: normalized.deviceHash } : {}),
                        updated_at: new Date().toISOString()
                    }).catch(() => null)
                );
            }
        }
        await Promise.all(writes);
        return normalized;
    }

    async function findOwnerByCode(rawCode) {
        const codeKey = canonicalizeCodeKey(rawCode);
        if (!codeKey) return null;
        const native = await hasNativeSchema();
        const displayCode = formatDisplayCode(codeKey);
        if (native) {
            const res = await supaRest(
                `user_entitlements?select=email,device_hash,referred_by_email,referral_code&referral_code=ilike.${encodeURIComponent(displayCode)}&limit=1`
            ).catch(() => null);
            const row = Array.isArray(res?.data) && res.data[0];
            if (row && isRealEmail(row.email)) {
                return {
                    ownerEmail: normalizeEmail(row.email),
                    codeKey,
                    displayCode: formatDisplayCode(row.referral_code || displayCode),
                    ownerDeviceHash: row.device_hash || null
                };
            }
        }
        const sysRow = await getSysRow(`${SYS_CODE_PREFIX}${codeKey}`);
        if (sysRow?.payer_name && isRealEmail(sysRow.payer_name)) {
            return {
                ownerEmail: normalizeEmail(sysRow.payer_name),
                codeKey,
                displayCode: formatDisplayCode(sysRow.last_mp_payment_id || displayCode),
                ownerDeviceHash: null
            };
        }
        return null;
    }

    async function findDeviceRedemption(deviceHash) {
        const cleanHash = String(deviceHash || '').trim();
        if (!cleanHash) return null;
        const native = await hasNativeSchema();
        if (native) {
            const res = await supaRest(
                `referral_redemptions?select=code_used,referrer_email,referred_email,referred_device_hash&referred_device_hash=eq.${encodeURIComponent(cleanHash)}&limit=1`
            ).catch(() => null);
            const row = Array.isArray(res?.data) && res.data[0];
            if (row?.referred_email) {
                return {
                    referredEmail: normalizeEmail(row.referred_email),
                    referrerEmail: normalizeEmail(row.referrer_email),
                    codeUsed: formatDisplayCode(row.code_used)
                };
            }
        }
        const sysRow = await getSysRow(`${SYS_DEV_PREFIX}${cleanHash}`);
        if (sysRow?.payer_name && isRealEmail(sysRow.payer_name)) {
            return {
                referredEmail: normalizeEmail(sysRow.payer_name),
                referrerEmail: null,
                codeUsed: formatDisplayCode(sysRow.last_mp_payment_id || '')
            };
        }
        return null;
    }

    async function recordDeviceRedemption({ code, referrerEmail, referredEmail, deviceHash, source = 'app' }) {
        const cleanReferred = normalizeEmail(referredEmail);
        const cleanReferrer = normalizeEmail(referrerEmail);
        const displayCode = formatDisplayCode(code);
        const codeKey = canonicalizeCodeKey(code);
        const writes = [];

        if (deviceHash) {
            writes.push(
                upsertSysRow(`${SYS_DEV_PREFIX}${deviceHash}`, 'sys_referral_device', {
                    payerName: cleanReferred,
                    marker: codeKey,
                    amount: 0
                })
            );
        }

        const native = await hasNativeSchema();
        if (native) {
            writes.push(
                supaRest('referral_redemptions?on_conflict=referred_email', 'POST', {
                    code_used: displayCode,
                    referrer_email: cleanReferrer,
                    referred_email: cleanReferred,
                    ...(deviceHash ? { referred_device_hash: deviceHash } : {}),
                    source
                }, { Prefer: 'resolution=merge-duplicates' }).catch(() => null)
            );
        }

        await Promise.all(writes);
    }

    function toPublicSummary(state) {
        const cfg = getPlanConfig();
        const discountPercent = state?.discountPercent >= cfg.discountPercent ? cfg.discountPercent : 0;
        const effectiveAmount = discountPercent > 0 ? cfg.discountedAmount : cfg.planAmount;
        const vipUnlocked = Boolean(state?.vipUnlocked || discountPercent > 0 || (state?.usesCount || 0) > 0);
        const upsellUnlocked = Boolean(state?.upsellUnlocked || vipUnlocked);
        return {
            referralCode: state?.referralCode || null,
            referredByCode: state?.referredByCode || null,
            referralUsesCount: Number(state?.usesCount || 0),
            discountPercent,
            hasDiscount: discountPercent > 0,
            vipUnlocked,
            upsellUnlocked,
            maxProfiles: vipUnlocked ? cfg.vipMaxProfiles : cfg.standardMaxProfiles,
            baseAmount: cfg.planAmount,
            formattedBaseAmount: formatBrl(cfg.planAmount),
            effectiveAmount,
            formattedEffectiveAmount: formatBrl(effectiveAmount)
        };
    }

    async function ensureUserReferralProfile(email, { deviceHash = null, existingEnt = null } = {}) {
        const cleanEmail = normalizeEmail(email);
        if (!isRealEmail(cleanEmail)) {
            return toPublicSummary(null);
        }
        const current = await getUserReferralState(cleanEmail, existingEnt);
        let changed = false;
        const next = { ...current };

        if (deviceHash && !next.deviceHash) {
            next.deviceHash = deviceHash;
            changed = true;
        }

        if (!next.referralCode) {
            for (let attempt = 0; attempt < 8; attempt += 1) {
                const candidateKey = generateCandidateCodeKey();
                const existingOwner = await findOwnerByCode(candidateKey);
                if (!existingOwner) {
                    const displayCode = formatDisplayCode(candidateKey);
                    await upsertSysRow(`${SYS_CODE_PREFIX}${candidateKey}`, 'sys_referral_code', {
                        payerName: cleanEmail,
                        marker: displayCode,
                        amount: 0
                    });
                    next.referralCode = displayCode;
                    changed = true;
                    break;
                }
            }
        }

        if (changed) {
            await persistUserReferralState(cleanEmail, next, existingEnt);
        }
        return toPublicSummary(next);
    }

    async function validateReferralCode({ code, email = null, deviceHash = null }) {
        const cfg = getPlanConfig();
        const cleanEmail = normalizeEmail(email);
        const codeKey = canonicalizeCodeKey(code);
        if (!codeKey) {
            return {
                ok: false,
                status: 400,
                code: 'INVALID_REFERRAL_CODE',
                error: 'Informe um código de indicação válido (ex: CINE-7K4M9).'
            };
        }

        const owner = await findOwnerByCode(codeKey);
        if (!owner) {
            return {
                ok: false,
                status: 404,
                code: 'REFERRAL_CODE_NOT_FOUND',
                error: 'Código de indicação não encontrado. Confira as letras e tente novamente.'
            };
        }

        if (cleanEmail && owner.ownerEmail === cleanEmail) {
            return {
                ok: false,
                status: 400,
                code: 'SELF_REFERRAL_NOT_ALLOWED',
                error: 'Você não pode aplicar o próprio código na sua conta. Compartilhe com um amigo em outro celular!'
            };
        }

        const [ownerState, userState, deviceRedemption, deviceTrialEnt] = await Promise.all([
            getUserReferralState(owner.ownerEmail),
            isRealEmail(cleanEmail) ? getUserReferralState(cleanEmail) : Promise.resolve(null),
            deviceHash ? findDeviceRedemption(deviceHash) : Promise.resolve(null),
            deviceHash && findDeviceTrialEntitlement ? findDeviceTrialEntitlement(deviceHash) : Promise.resolve(null)
        ]);

        const ownerDeviceMatch = Boolean(
            deviceHash && (
                (ownerState?.deviceHash && ownerState.deviceHash === deviceHash) ||
                (owner.ownerDeviceHash && owner.ownerDeviceHash === deviceHash) ||
                (deviceTrialEnt?.email && normalizeEmail(deviceTrialEnt.email) === owner.ownerEmail)
            )
        );
        if (ownerDeviceMatch) {
            return {
                ok: false,
                status: 403,
                code: 'SAME_DEVICE_REFERRAL_BLOCKED',
                error: 'Não é possível usar um código criado neste mesmo aparelho. Peça o código de um amigo em outro dispositivo.'
            };
        }

        if (userState?.referredByCode) {
            if (canonicalizeCodeKey(userState.referredByCode) === codeKey) {
                return {
                    ok: true,
                    alreadyApplied: true,
                    code: owner.displayCode,
                    codeKey,
                    ownerEmail: owner.ownerEmail,
                    discountPercent: cfg.discountPercent,
                    baseAmount: cfg.planAmount,
                    formattedBaseAmount: formatBrl(cfg.planAmount),
                    effectiveAmount: cfg.discountedAmount,
                    formattedEffectiveAmount: formatBrl(cfg.discountedAmount),
                    vipUnlocked: true
                };
            }
            return {
                ok: false,
                status: 409,
                code: 'REFERRAL_ALREADY_APPLIED',
                error: `Esta conta já utilizou o código de indicação ${userState.referredByCode}.`
            };
        }

        if (deviceRedemption && (!cleanEmail || deviceRedemption.referredEmail !== cleanEmail)) {
            return {
                ok: false,
                status: 403,
                code: 'DEVICE_REFERRAL_ALREADY_USED',
                error: 'Este aparelho já resgatou um código de indicação anteriormente. Limite de 1 resgate por dispositivo.'
            };
        }

        return {
            ok: true,
            alreadyApplied: false,
            code: owner.displayCode,
            codeKey,
            ownerEmail: owner.ownerEmail,
            discountPercent: cfg.discountPercent,
            baseAmount: cfg.planAmount,
            formattedBaseAmount: formatBrl(cfg.planAmount),
            effectiveAmount: cfg.discountedAmount,
            formattedEffectiveAmount: formatBrl(cfg.discountedAmount),
            vipUnlocked: true
        };
    }

    async function rewardReferrer({ ownerEmail, code, referredEmail, deviceHash = null, source = 'app' }) {
        const cleanOwner = normalizeEmail(ownerEmail);
        if (!isRealEmail(cleanOwner)) return null;
        const cfg = getPlanConfig();
        await ensureUserReferralProfile(cleanOwner);
        const ownerState = await getUserReferralState(cleanOwner);
        const updatedOwner = {
            ...ownerState,
            usesCount: Number(ownerState.usesCount || 0) + 1,
            discountPercent: Math.max(Number(ownerState.discountPercent || 0), cfg.discountPercent),
            vipUnlocked: true,
            upsellUnlocked: true
        };
        await persistUserReferralState(cleanOwner, updatedOwner);
        await recordDeviceRedemption({
            code,
            referrerEmail: cleanOwner,
            referredEmail,
            deviceHash,
            source
        });
        return toPublicSummary(updatedOwner);
    }

    async function redeemReferralCode({ code, referredEmail, deviceHash = null, source = 'app', deferReferrerReward = false }) {
        const cleanEmail = normalizeEmail(referredEmail);
        if (!isRealEmail(cleanEmail)) {
            return { ok: false, status: 400, code: 'EMAIL_REQUIRED', error: 'Informe um Gmail válido para aplicar o código.' };
        }
        const validation = await validateReferralCode({ code, email: cleanEmail, deviceHash });
        if (!validation.ok) return validation;

        if (validation.alreadyApplied) {
            const summary = await ensureUserReferralProfile(cleanEmail, { deviceHash });
            return { ok: true, alreadyApplied: true, referral: summary, code: validation.code };
        }

        if (!deferReferrerReward && !deviceHash) {
            return {
                ok: false,
                status: 400,
                code: 'DEVICE_ID_REQUIRED',
                error: 'Valide pelo aplicativo para ativar o código de indicação no seu dispositivo.'
            };
        }

        const cfg = getPlanConfig();
        await ensureUserReferralProfile(cleanEmail, { deviceHash });
        const current = await getUserReferralState(cleanEmail);
        const nextReferredState = {
            ...current,
            referredByCode: validation.code,
            referredByEmail: validation.ownerEmail,
            discountPercent: Math.max(Number(current.discountPercent || 0), cfg.discountPercent),
            vipUnlocked: true,
            upsellUnlocked: true,
            ...(deviceHash && !current.deviceHash ? { deviceHash } : {})
        };
        const savedReferred = await persistUserReferralState(cleanEmail, nextReferredState);

        let referrerSummary = null;
        if (!deferReferrerReward) {
            referrerSummary = await rewardReferrer({
                ownerEmail: validation.ownerEmail,
                code: validation.code,
                referredEmail: cleanEmail,
                deviceHash,
                source
            });
        }

        return {
            ok: true,
            alreadyApplied: false,
            code: validation.code,
            ownerEmail: validation.ownerEmail,
            deferredReferrerReward: Boolean(deferReferrerReward),
            referral: toPublicSummary(savedReferred),
            referrerSummary
        };
    }

    async function buildCheckoutQuote({ email = null, referralCode = null, deviceHash = null, upsellSelected = false }) {
        const cfg = getPlanConfig();
        const cleanEmail = normalizeEmail(email);
        const userState = isRealEmail(cleanEmail) ? await getUserReferralState(cleanEmail) : null;
        const cleanInputCode = String(referralCode || '').trim();

        let discountPercent = 0;
        let appliedCode = null;
        let pendingReferrerOwner = null;

        if (userState && userState.discountPercent >= cfg.discountPercent) {
            discountPercent = cfg.discountPercent;
            appliedCode = userState.referredByCode || (userState.usesCount > 0 ? 'INDICACAO_ATIVA' : 'DESCONTO_50');
        } else if (cleanInputCode) {
            const val = await validateReferralCode({
                code: cleanInputCode,
                email: cleanEmail || null,
                deviceHash: deviceHash || null
            });
            if (!val.ok) {
                return { ok: false, status: val.status, code: val.code, error: val.error };
            }
            discountPercent = cfg.discountPercent;
            appliedCode = val.code;
            pendingReferrerOwner = val.ownerEmail;
        }

        const hasDiscount = discountPercent >= cfg.discountPercent;
        const basePayAmount = hasDiscount ? cfg.discountedAmount : cfg.planAmount;
        const upsellEnabled = Boolean(cfg.upsell.enabled && cfg.upsell.amount > 0);
        // Se tem indicação válida, o Order Bump entra de brinde (R$ 0,00); sem indicação é opcional pago
        const upsellIncludedFree = Boolean(hasDiscount && upsellEnabled);
        const applyUpsell = upsellIncludedFree || Boolean(upsellSelected && upsellEnabled);
        const upsellAmount = upsellIncludedFree ? 0 : (applyUpsell ? Number(cfg.upsell.amount) : 0);
        const totalAmount = Number((basePayAmount + upsellAmount).toFixed(2));

        return {
            ok: true,
            anchorAmount: cfg.planAmount,
            formattedAnchorAmount: formatBrl(cfg.planAmount),
            baseAmount: basePayAmount,
            formattedBaseAmount: formatBrl(basePayAmount),
            discountPercent,
            hasDiscount,
            appliedCode,
            pendingReferrerOwner,
            upsellSelected: applyUpsell,
            upsellIncludedFree,
            upsellId: applyUpsell ? cfg.upsell.id : null,
            upsellAmount,
            formattedUpsellAmount: upsellIncludedFree ? 'GRÁTIS' : formatBrl(upsellAmount, 0),
            totalAmount,
            formattedTotalAmount: formatBrl(totalAmount)
        };
    }

    async function savePixMetadata(mpPaymentId, meta) {
        if (!mpPaymentId) return;
        await upsertSysRow(`${SYS_PIXMETA_PREFIX}${mpPaymentId}`, 'sys_pix_meta', {
            payerName: JSON.stringify(meta || {}),
            marker: meta?.referralCode || null,
            amount: Number(meta?.expectedAmount || 0)
        }).catch(() => null);
    }

    async function loadPixMetadata(mpPaymentId, localPaymentRow = null, mpRes = null) {
        const fromTicket = decodeMetaTokenFromUrl(localPaymentRow?.ticket_url);
        if (fromTicket) return fromTicket;
        if (localPaymentRow && (localPaymentRow.expected_amount || localPaymentRow.referral_code_applied)) {
            return {
                expectedAmount: Number(localPaymentRow.expected_amount || localPaymentRow.amount || 0),
                discountPercent: Number(localPaymentRow.discount_percent || 0),
                referralCode: localPaymentRow.referral_code_applied || null,
                upsellSelected: Boolean(localPaymentRow.upsell_selected),
                upsellAmount: Number(localPaymentRow.upsell_amount || 0)
            };
        }
        if (mpRes?.metadata?.expected_amount) {
            return {
                expectedAmount: Number(mpRes.metadata.expected_amount || 0),
                discountPercent: Number(mpRes.metadata.discount_percent || 0),
                referralCode: mpRes.metadata.referral_code || null,
                pendingReferrerOwner: mpRes.metadata.pending_referrer_owner || null,
                upsellSelected: Boolean(mpRes.metadata.upsell_selected === true || mpRes.metadata.upsell_selected === 'true'),
                upsellAmount: Number(mpRes.metadata.upsell_amount || 0)
            };
        }
        if (mpPaymentId) {
            const sysRow = await getSysRow(`${SYS_PIXMETA_PREFIX}${mpPaymentId}`);
            const parsed = parseJsonSafe(sysRow?.payer_name);
            if (parsed) return parsed;
        }
        return null;
    }

    async function finalizePaymentBenefits({ mpPaymentId, email, meta = null }) {
        const cleanEmail = normalizeEmail(email);
        if (!isRealEmail(cleanEmail)) return;
        const resolvedMeta = meta || (await loadPixMetadata(mpPaymentId, null, null));
        if (!resolvedMeta) return;

        const current = await getUserReferralState(cleanEmail);
        let changed = false;
        const next = { ...current };
        if (resolvedMeta.upsellSelected && !next.upsellUnlocked) {
            next.upsellUnlocked = true;
            next.vipUnlocked = true;
            changed = true;
        }
        if (resolvedMeta.referralCode && Number(resolvedMeta.discountPercent || 0) >= getPlanConfig().discountPercent) {
            if (!next.referredByCode && resolvedMeta.pendingReferrerOwner) {
                next.referredByCode = formatDisplayCode(resolvedMeta.referralCode);
                next.referredByEmail = normalizeEmail(resolvedMeta.pendingReferrerOwner);
            }
            next.discountPercent = Math.max(Number(next.discountPercent || 0), getPlanConfig().discountPercent);
            next.vipUnlocked = true;
            changed = true;
        }
        if (changed) {
            await persistUserReferralState(cleanEmail, next);
        }

        // Se o código foi digitado apenas no checkout do site (sem aparelho verificado antes), recompensa o indicador agora que o PIX foi pago
        if (resolvedMeta.pendingReferrerOwner && resolvedMeta.referralCode && !resolvedMeta.referrerRewarded) {
            await rewardReferrer({
                ownerEmail: resolvedMeta.pendingReferrerOwner,
                code: resolvedMeta.referralCode,
                referredEmail: cleanEmail,
                deviceHash: null,
                source: 'web_pix_approved'
            });
            await savePixMetadata(mpPaymentId, { ...resolvedMeta, referrerRewarded: true });
        }
    }

    function isPaymentAmountValid(amount, createdAtIso = null, paymentMeta = null) {
        const cfg = getPlanConfig();
        const num = parseFloat(amount || '0');
        if (!Number.isFinite(num) || num <= 0) return false;

        if (num >= cfg.planAmount - 0.05) return true;

        const expectedAmount = parseFloat(paymentMeta?.expectedAmount || paymentMeta?.expected_amount || '0');
        if (Number.isFinite(expectedAmount) && expectedAmount >= cfg.discountedAmount - 0.05) {
            if (num >= expectedAmount - 0.05) return true;
        }

        const hasVerifiedReferral = Number(paymentMeta?.discountPercent || paymentMeta?.discount_percent || 0) >= cfg.discountPercent
            || Boolean(paymentMeta?.referralCode || paymentMeta?.referral_code || paymentMeta?.referral_code_applied);
        if (hasVerifiedReferral && num >= cfg.discountedAmount - 0.05) {
            return true;
        }

        if (createdAtIso) {
            const ts = Date.parse(createdAtIso);
            if (Number.isFinite(ts)) {
                if (ts < LEGACY_TEN_CUTOFF_MS && num >= 9.95) return true;
                if (ts < UPGRADE_100_CUTOFF_MS && num >= 28.95) return true;
            }
        }
        return false;
    }

    return {
        canonicalizeCodeKey,
        formatDisplayCode,
        formatBrl,
        encodeMetaToken,
        hasNativeSchema,
        getUserReferralState,
        ensureUserReferralProfile,
        validateReferralCode,
        redeemReferralCode,
        buildCheckoutQuote,
        savePixMetadata,
        loadPixMetadata,
        finalizePaymentBenefits,
        toPublicSummary,
        isPaymentAmountValid
    };
}

module.exports = {
    createReferralService,
    canonicalizeCodeKey,
    formatDisplayCode,
    formatBrl,
    normalizeEmail,
    UPGRADE_100_CUTOFF_MS,
    LEGACY_TEN_CUTOFF_MS
};
