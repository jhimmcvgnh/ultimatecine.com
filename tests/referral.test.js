const assert = require('node:assert/strict');
const { createReferralService } = require('../lib/referral');

function createMockSupabase() {
    const entitlements = new Map();
    const trialDevices = new Map();

    async function supaRest(pathWithQuery, method = 'GET', bodyObj = null) {
        if (pathWithQuery.startsWith('referral_redemptions')) {
            return { status: 400, data: { message: 'table does not exist' } };
        }
        if (pathWithQuery.includes('select=referral_code')) {
            return { status: 400, data: { message: 'column does not exist' } };
        }
        if (method === 'GET') {
            const mEmail = pathWithQuery.match(/email=eq\.([^&]+)/);
            if (mEmail) {
                const email = decodeURIComponent(mEmail[1]);
                const row = entitlements.get(email);
                return { status: 200, data: row ? [row] : [] };
            }
            return { status: 200, data: [] };
        }
        if (method === 'POST' && pathWithQuery.startsWith('user_entitlements')) {
            const email = bodyObj.email;
            const prev = entitlements.get(email) || {};
            entitlements.set(email, { ...prev, ...bodyObj });
            return { status: 200, data: [entitlements.get(email)] };
        }
        if (method === 'PATCH' && pathWithQuery.startsWith('user_entitlements')) {
            const mEmail = pathWithQuery.match(/email=eq\.([^&]+)/);
            if (mEmail) {
                const email = decodeURIComponent(mEmail[1]);
                const prev = entitlements.get(email);
                if (prev) entitlements.set(email, { ...prev, ...bodyObj });
            }
            return { status: 200, data: [] };
        }
        return { status: 200, data: [] };
    }

    async function findDeviceTrialEntitlement(deviceHash) {
        return trialDevices.get(deviceHash) || null;
    }

    return { entitlements, trialDevices, supaRest, findDeviceTrialEntitlement };
}

async function runTests() {
    const db = createMockSupabase();
    let upsellEnabled = true;

    const service = createReferralService({
        supaRest: db.supaRest,
        findDeviceTrialEntitlement: db.findDeviceTrialEntitlement,
        getPlanConfig: () => ({
            id: 'plano_unico_100',
            name: 'Cine Ultimate',
            planAmount: 100.0,
            discountedAmount: 50.0,
            discountPercent: 50,
            standardMaxProfiles: 4,
            vipMaxProfiles: 8,
            upsell: {
                enabled: upsellEnabled,
                id: 'pack_vip_extra',
                name: 'Pacote VIP',
                badge: 'EXTRA',
                description: 'Extras VIP',
                amount: 19.90
            }
        })
    });

    // 1. Auto-gera código único para Usuário A no dispositivo devA
    const aliceProfile = await service.ensureUserReferralProfile('alice@gmail.com', { deviceHash: 'devA_hash_123456' });
    assert.ok(aliceProfile.referralCode && aliceProfile.referralCode.startsWith('CINE-'));
    assert.equal(aliceProfile.effectiveAmount, 100);
    assert.equal(aliceProfile.vipUnlocked, false);
    assert.equal(aliceProfile.maxProfiles, 4);

    // 2. Bloqueia auto-indicação (mesmo Gmail)
    const selfEmailRes = await service.validateReferralCode({
        code: aliceProfile.referralCode,
        email: 'alice@gmail.com',
        deviceHash: 'devB_hash_999999'
    });
    assert.equal(selfEmailRes.ok, false);
    assert.equal(selfEmailRes.code, 'SELF_REFERRAL_NOT_ALLOWED');

    // 3. Bloqueia segunda conta no mesmo aparelho de Alice (auto-indicação por aparelho)
    const sameDeviceRes = await service.validateReferralCode({
        code: aliceProfile.referralCode,
        email: 'alice2@gmail.com',
        deviceHash: 'devA_hash_123456'
    });
    assert.equal(sameDeviceRes.ok, false);
    assert.equal(sameDeviceRes.code, 'SAME_DEVICE_REFERRAL_BLOCKED');

    // 4. Amigo Bob em outro aparelho aplica código de Alice -> ambos ganham 50% (R$ 50,00) + VIP (8 perfis)
    const redeemRes = await service.redeemReferralCode({
        code: aliceProfile.referralCode,
        referredEmail: 'bob@gmail.com',
        deviceHash: 'devB_hash_999999',
        source: 'trial_register',
        deferReferrerReward: false
    });
    assert.equal(redeemRes.ok, true);
    assert.equal(redeemRes.referral.effectiveAmount, 50);
    assert.equal(redeemRes.referral.vipUnlocked, true);
    assert.equal(redeemRes.referral.maxProfiles, 8);
    assert.equal(redeemRes.referrerSummary.effectiveAmount, 50);
    assert.equal(redeemRes.referrerSummary.referralUsesCount, 1);
    assert.equal(redeemRes.referrerSummary.vipUnlocked, true);
    assert.equal(redeemRes.referrerSummary.maxProfiles, 8);

    // 5. Terceira conta no mesmo dispositivo de Bob não pode resgatar outro código
    const charlieProfile = await service.ensureUserReferralProfile('charlie@gmail.com', { deviceHash: 'devC_hash_777777' });
    const deviceReuse = await service.validateReferralCode({
        code: charlieProfile.referralCode,
        email: 'bob2@gmail.com',
        deviceHash: 'devB_hash_999999'
    });
    assert.equal(deviceReuse.ok, false);
    assert.equal(deviceReuse.code, 'DEVICE_REFERRAL_ALREADY_USED');

    // 6. Cotação com Order Bump ativo: SEM indicação cobra +R$ 19,90 (119,90); COM indicação sai GRÁTIS (R$ 50,00)
    const fullQuoteWithUpsell = await service.buildCheckoutQuote({
        email: 'semcodigo@gmail.com',
        upsellSelected: true
    });
    assert.equal(fullQuoteWithUpsell.ok, true);
    assert.equal(fullQuoteWithUpsell.baseAmount, 100);
    assert.equal(fullQuoteWithUpsell.upsellSelected, true);
    assert.equal(fullQuoteWithUpsell.upsellIncludedFree, false);
    assert.equal(fullQuoteWithUpsell.upsellAmount, 19.9);
    assert.equal(fullQuoteWithUpsell.totalAmount, 119.9);

    const referralQuoteFreeUpsell = await service.buildCheckoutQuote({
        email: 'bob@gmail.com',
        upsellSelected: true
    });
    assert.equal(referralQuoteFreeUpsell.ok, true);
    assert.equal(referralQuoteFreeUpsell.baseAmount, 50);
    assert.equal(referralQuoteFreeUpsell.upsellSelected, true);
    assert.equal(referralQuoteFreeUpsell.upsellIncludedFree, true);
    assert.equal(referralQuoteFreeUpsell.upsellAmount, 0);
    assert.equal(referralQuoteFreeUpsell.formattedUpsellAmount, 'GRÁTIS');
    assert.equal(referralQuoteFreeUpsell.totalAmount, 50);

    upsellEnabled = false;
    const quoteUpsellDisabled = await service.buildCheckoutQuote({
        email: 'bob@gmail.com',
        upsellSelected: true
    });
    assert.equal(quoteUpsellDisabled.upsellSelected, false);
    assert.equal(quoteUpsellDisabled.upsellIncludedFree, false);
    assert.equal(quoteUpsellDisabled.totalAmount, 50);

    // 7. Indicação feita apenas pelo site (deferReferrerReward): só recompensa após PIX aprovado
    const webQuote = await service.buildCheckoutQuote({
        email: 'diana@gmail.com',
        referralCode: charlieProfile.referralCode,
        upsellSelected: false
    });
    assert.equal(webQuote.ok, true);
    assert.equal(webQuote.totalAmount, 50);
    assert.equal(webQuote.pendingReferrerOwner, 'charlie@gmail.com');

    let charlieBeforePay = await service.ensureUserReferralProfile('charlie@gmail.com');
    assert.equal(charlieBeforePay.referralUsesCount, 0);
    assert.equal(charlieBeforePay.effectiveAmount, 100);

    await service.finalizePaymentBenefits({
        mpPaymentId: 'mp_999',
        email: 'diana@gmail.com',
        meta: {
            expectedAmount: 50,
            discountPercent: 50,
            referralCode: charlieProfile.referralCode,
            pendingReferrerOwner: 'charlie@gmail.com',
            upsellSelected: false
        }
    });
    const charlieAfterPay = await service.ensureUserReferralProfile('charlie@gmail.com');
    assert.equal(charlieAfterPay.referralUsesCount, 1);
    assert.equal(charlieAfterPay.effectiveAmount, 50);
    assert.equal(charlieAfterPay.vipUnlocked, true);

    // 8. Validação de valores no Mercado Pago
    assert.equal(service.isPaymentAmountValid(50, '2026-12-10T05:00:00.000Z', null), false);
    assert.equal(service.isPaymentAmountValid(50, '2026-12-10T05:00:00.000Z', { expectedAmount: 50, discountPercent: 50 }), true);
    assert.equal(service.isPaymentAmountValid(100, '2026-12-10T05:00:00.000Z', null), true);
    assert.equal(service.isPaymentAmountValid(29, '2026-12-09T12:00:00.000Z', null), true);
    assert.equal(service.isPaymentAmountValid(29, '2026-12-10T05:00:00.000Z', null), false);

    console.log('ALL 8 REFERRAL & PRICING BACKEND TESTS PASSED');
}

runTests().catch(err => {
    console.error(err);
    process.exit(1);
});
