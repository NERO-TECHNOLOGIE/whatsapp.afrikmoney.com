import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import paymentHandler from '../../src/handlers/PaymentHandler.js';
import stateService from '../../src/services/StateService.js';
import authService from '../../src/services/AuthService.js';
import paymentService from '../../src/services/PaymentService.js';
import merchantService from '../../src/services/MerchantService.js';

import { createMockSock, lastText, fakeMsg, uniquePhone } from './_helpers.js';

describe('PaymentHandler — code step', () => {
    test('a valid code with services confirms the merchant and lists them as motif choices', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'code');

        t.mock.method(merchantService, 'checkMerchant', async () => ({
            id: 'm1', company_name: 'Shop Test', merchant_phone: '22990000001', service_fee: 0,
            available_operators: [], services: [{ id: 's1', name: 'Livraison' }, { id: 's2', name: 'Installation' }],
        }));

        await paymentHandler.handleMerchantPayment(sock, fullId, 'code', 'SHOP01', fakeMsg(), sessionId);
        const call = sent[sent.length - 1];
        const rows = call.content.sections[0].rows;
        assert.deepEqual(rows.map(r => r.title), ['Livraison', 'Installation']);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
    });

    test('an unknown code says the merchant doesn\'t exist and offers a link to register', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'code');

        t.mock.method(merchantService, 'checkMerchant', async () => { throw new Error('Code marchand invalide'); });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'code', 'DOESNOTEXIST', fakeMsg(), sessionId);
        const text = lastText(sent);
        assert.match(text, /n'existe pas/);
        assert.match(text, /wa\.me\/22900000000/); // sock.user.id from the mock, normalized
        assert.match(text, /afrikmoney\.com/);
        // Still on the code step — the client can try another code
        assert.equal(stateService.getCurrentStep(sessionId), 'code');
    });

    test('a merchant with no configured services falls back to a free-text motif prompt', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'code');

        t.mock.method(merchantService, 'checkMerchant', async () => ({
            id: 'm1', company_name: 'Shop Test', merchant_phone: '22990000001', service_fee: 0, available_operators: [], services: [],
        }));

        await paymentHandler.handleMerchantPayment(sock, fullId, 'code', 'SHOP01', fakeMsg(), sessionId);
        assert.match(lastText(sent), /motif/);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
    });
});

describe('PaymentHandler — object step', () => {
    test('selecting a service from the list stores its name as the object', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'object', {
            cached_services: [{ id: 's1', name: 'Livraison' }, { id: 's2', name: 'Installation' }],
        });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', '2', fakeMsg(), sessionId);
        assert.equal(stateService.getData(sessionId, 'object'), 'Installation');
        assert.equal(stateService.getCurrentStep(sessionId), 'amount');
        assert.match(lastText(sent), /Montant du paiement/);
    });

    test('an out-of-range service selection re-prompts without advancing', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'object', {
            cached_services: [{ id: 's1', name: 'Livraison' }],
        });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', '9', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Choix invalide/);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
    });

    test('non-numeric input re-prompts without advancing', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'object', {
            cached_services: [{ id: 's1', name: 'Livraison' }],
        });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', 'un truc random', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Choix invalide/);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
    });

    test('without configured services, free text is accepted as the object', async () => {
        const sessionId = uniquePhone();
        const { sock } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'object');

        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', 'Facture électricité', fakeMsg(), sessionId);
        assert.equal(stateService.getData(sessionId, 'object'), 'Facture électricité');
        assert.equal(stateService.getCurrentStep(sessionId), 'amount');
    });

    test('without configured services, an empty motif is rejected', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'object');

        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', '   ', fakeMsg(), sessionId);
        assert.match(lastText(sent), /ne peut pas être vide/);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
    });
});

function seedAmountStepState(sessionId, extra = {}) {
    stateService.setState(sessionId, 'merchant_payment', 'amount', {
        merchant_code: 'SHOP01',
        merchant_id: 'm1',
        merchant_name: 'Shop Test',
        merchant_phone: '22990000001',
        service_fee: 0,
        object: 'Facture',
        ...extra
    });
}

describe('PaymentHandler — amount step', () => {
    test('rejects zero / non-numeric amounts', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedAmountStepState(sessionId);

        await paymentHandler.handleMerchantPayment(sock, fullId, 'amount', '0', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Montant invalide/);

        await paymentHandler.handleMerchantPayment(sock, fullId, 'amount', 'abc', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Montant invalide/);

        assert.equal(stateService.getCurrentStep(sessionId), 'amount');
    });

    test('accepts a valid amount and only lists operators the merchant configured', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedAmountStepState(sessionId, { available_operators: ['mtn_bj'] });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'amount', '1500', fakeMsg(), sessionId);

        assert.equal(stateService.getData(sessionId, 'amount'), 1500);
        assert.equal(stateService.getCurrentStep(sessionId), 'source');
        const call = sent[sent.length - 1];
        const labels = call.content.nativeFlow.map(b => b.text);
        assert.ok(labels.some(l => l.includes('MTN')));
        assert.ok(!labels.some(l => l.includes('FLOOZ')));
    });
});

describe('PaymentHandler — source step', () => {
    test('"4" goes back to the amount step', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', { amount: 500 });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '4', fakeMsg(), sessionId);
        assert.equal(stateService.getCurrentStep(sessionId), 'amount');
        assert.match(lastText(sent), /Montant du paiement/);
    });

    test('invalid operator choice is rejected', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', { amount: 500 });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '9', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Choix invalide/);
    });

    test('unregistered user is told to register first', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', { amount: 500 });

        t.mock.method(authService, 'authenticate', async () => null);
        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '1', fakeMsg(), sessionId);
        assert.match(lastText(sent), /pas encore inscrit/);
    });

    test('missing payer phone for chosen operator re-shows the operator menu with a warning', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', { amount: 500, service_fee: 0 });

        t.mock.method(authService, 'authenticate', async () => ({ num_mtn: null, num_moov: null, num_celtiis: null }));
        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '1', fakeMsg(), sessionId);

        const warned = sent.some(s => (s.content.text || '').includes("n'avez pas de numéro"));
        assert.ok(warned);
    });

    test('valid operator + phone moves straight to confirmation summary', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', {
            amount: 1000, service_fee: 0, merchant_name: 'Shop', merchant_code: 'S1', object: 'Test'
        });

        t.mock.method(authService, 'authenticate', async () => ({ num_mtn: '22990000002' }));
        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '1', fakeMsg(), sessionId);

        assert.equal(stateService.getCurrentStep(sessionId), 'confirmation');
        assert.equal(stateService.getData(sessionId, 'source'), 'MTN');
        assert.match(lastText(sent), /Confirmez-vous ce paiement/);
    });

    test('external P2P recipient is asked for their phone number after operator choice', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'source', {
            amount: 1000, is_p2p: true, merchant_name: 'Destinataire Externe'
        });

        t.mock.method(authService, 'authenticate', async () => ({ num_mtn: '22990000002' }));
        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '1', fakeMsg(), sessionId);

        assert.equal(stateService.getCurrentStep(sessionId), 'recipient_phone');
        assert.match(lastText(sent), /numéro \*MTN\* du destinataire/);
    });
});

describe('PaymentHandler — recipient phone step (external P2P)', () => {
    test('rejects too-short phone numbers', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'recipient_phone', { amount: 500 });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'recipient_phone', '123', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Numéro invalide/);
        assert.equal(stateService.getCurrentStep(sessionId), 'recipient_phone');
    });

    test('valid phone stores it and shows the confirmation summary', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'recipient_phone', {
            amount: 500, is_p2p: true, merchant_name: 'Destinataire Externe'
        });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'recipient_phone', '229 91 23 45 67', fakeMsg(), sessionId);
        assert.equal(stateService.getData(sessionId, 'p2p_recipient_phone'), '22991234567');
        assert.equal(stateService.getCurrentStep(sessionId), 'confirmation');
    });
});

describe('PaymentHandler — confirmation step', () => {
    function seedConfirmState(sessionId, extra = {}) {
        stateService.setState(sessionId, 'merchant_payment', 'confirmation', {
            amount: 1000, merchant_code: 'S1', merchant_name: 'Shop', object: 'Test',
            source: 'MTN', user_phone: '22990000002', merchant_phone: '22990000003',
            ...extra
        });
    }

    test('"2" goes back to operator selection', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId);

        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '2', fakeMsg(), sessionId);
        assert.equal(stateService.getCurrentStep(sessionId), 'source');
    });

    test('anything other than "1"/"2" cancels the flow', async () => {
        const sessionId = uniquePhone();
        const { sock } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId);

        const result = await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', 'nope', fakeMsg(), sessionId);
        assert.equal(result, null);
    });

    test('P2P confirmation without a resolved recipient number errors out', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId, { is_p2p: true, p2p_recipient_phone: null });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '1', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Aucun numéro de paiement associé/);
    });

    test('successful merchant payment submits the right payload and starts polling', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId);

        let submitted = null;
        t.mock.method(paymentService, 'submitMerchantPayment', async (payload) => {
            submitted = payload;
            return { success: true, data: { reference: 'REF123' } };
        });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '1', fakeMsg(), sessionId);

        assert.equal(submitted.amount, 1000);
        assert.equal(submitted.merchant_code, 'S1');
        assert.equal(submitted.source, 'MTN');
        assert.match(lastText(sent), /Paiement en cours/);
        assert.equal(stateService.getData(sessionId, 'current_payment_ref'), 'REF123');

        // A background poll was scheduled (setTimeout, 5s) that would call
        // paymentService.checkPaymentStatus against the *real* production API
        // once this test's mocks are restored. Invalidate the ref so the poll's
        // own guard clause makes it a no-op whenever it eventually fires.
        stateService.clearState(sessionId);
    });

    test('API rejection shows the backend error message', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId);

        t.mock.method(paymentService, 'submitMerchantPayment', async () => ({
            success: false, error: { message: 'Solde insuffisant côté marchand' }
        }));

        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '1', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Solde insuffisant côté marchand/);
    });

    test('a thrown exception during submission is caught and reported', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        seedConfirmState(sessionId);

        t.mock.method(paymentService, 'submitMerchantPayment', async () => { throw new Error('SOCKET_HANG_UP'); });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '1', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Échec de l'initiation du paiement/);
    });

    test('group chat: plain-text reply to the wrong message is silently ignored', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = '120363425718811577@g.us';
        seedConfirmState(sessionId, { last_summary_id: 'REAL_MSG_ID' });

        const result = await paymentHandler.handleMerchantPayment(
            sock, fullId, 'confirmation', '1', fakeMsg({ quotedId: 'WRONG_ID' }), sessionId
        );
        assert.equal(result, undefined);
        assert.equal(sent.length, 0);
    });
});

describe('PaymentHandler — paiement simple vers un numéro MTN (sans code marchand)', () => {
    function start() {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'merchant_payment', 'code');
        return { sessionId, sock, sent, fullId };
    }

    for (const bad of ['22967030967', '0167030967', '229016703096']) {
        test(`refuse le format ${bad}`, async (t) => {
            const { sessionId, sock, sent, fullId } = start();
            const check = t.mock.method(merchantService, 'checkMerchant', async () => ({}));
            await paymentHandler.handleMerchantPayment(sock, fullId, 'code', bad, fakeMsg(), sessionId);
            assert.match(lastText(sent), /2290167030967/);
            assert.equal(stateService.getCurrentStep(sessionId), 'code');
            assert.equal(check.mock.callCount(), 0);
        });
    }

    test('parcours complet : MTN seul, bénéficiaire envoyé à la place du code marchand', async (t) => {
        const { sessionId, sock, sent, fullId } = start();
        t.mock.method(authService, 'authenticate', async () => ({ num_mtn: '2290197000000' }));
        let submitted = null;
        t.mock.method(paymentService, 'submitMerchantPayment', async (p) => { submitted = p; return { success: true, data: { reference: 'R1' } }; });

        await paymentHandler.handleMerchantPayment(sock, fullId, 'code', '2290167030967', fakeMsg(), sessionId);
        assert.equal(stateService.getCurrentStep(sessionId), 'object');
        await paymentHandler.handleMerchantPayment(sock, fullId, 'object', 'Loyer', fakeMsg(), sessionId);
        await paymentHandler.handleMerchantPayment(sock, fullId, 'amount', '5000', fakeMsg(), sessionId);

        const opMenu = JSON.stringify(sent[sent.length - 1].content);
        assert.match(opMenu, /MTN/);
        assert.doesNotMatch(opMenu, /FLOOZ|CELTIIS/);

        await paymentHandler.handleMerchantPayment(sock, fullId, 'source', '1', fakeMsg(), sessionId);
        assert.match(lastText(sent), /Bénéficiaire : \*?2290167030967/);
        await paymentHandler.handleMerchantPayment(sock, fullId, 'confirmation', '1', fakeMsg({ isButtonClick: true }), sessionId);

        assert.equal(submitted.beneficiary_phone, '2290167030967');
        assert.equal(submitted.merchant_code, undefined);
        assert.equal(submitted.source, 'MTN');
        assert.match(submitted.idempotency_key, /^bot-[0-9a-f-]{36}$/);
        stateService.clearState(sessionId);
    });

    test('un bénéficiaire resté en session ne détourne pas un paiement marchand suivant', async (t) => {
        const { sessionId, sock, fullId } = start();
        stateService.addData(sessionId, 'beneficiary_phone', '2290167030967');
        stateService.addData(sessionId, 'payment_plan_id', 'old_plan');

        await paymentHandler.startMerchantPaymentFlow(sock, fullId, sessionId);
        assert.equal(stateService.getData(sessionId, 'beneficiary_phone'), null);
        assert.equal(stateService.getData(sessionId, 'payment_plan_id'), null);
    });
});

describe('PaymentHandler — idempotence', () => {
    function seedConfirmState(sessionId) {
        stateService.setState(sessionId, 'merchant_payment', 'confirmation', {
            amount: 1000, merchant_code: 'S1', merchant_name: 'Shop', object: 'Test',
            source: 'MTN', user_phone: '22990000002', merchant_phone: '22990000003',
        });
    }

    test('re-confirmer le même récapitulatif renvoie la même clé ; un nouveau récapitulatif en crée une autre', async (t) => {
        const sessionId = uniquePhone();
        const { sock } = createMockSock();
        seedConfirmState(sessionId);
        await paymentHandler._sendPaymentSummary(sock, sessionId + '@s.whatsapp.net',
            { ...stateService.getData(sessionId), net: 1000, fees: 30, total: 1030 }, sessionId);

        const keys = [];
        t.mock.method(paymentService, 'submitMerchantPayment', async (p) => {
            keys.push(p.idempotency_key);
            return keys.length === 1
                ? { success: false, error: { message: 'timeout of 90000ms exceeded' } }
                : { success: true, data: { reference: 'R2' } };
        });

        await paymentHandler.handleMerchantPayment(sock, sessionId + '@s.whatsapp.net', 'confirmation', '1', fakeMsg({ isButtonClick: true }), sessionId);
        await paymentHandler.handleMerchantPayment(sock, sessionId + '@s.whatsapp.net', 'confirmation', '1', fakeMsg({ isButtonClick: true }), sessionId);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], keys[1], 'un nouvel essai doit réutiliser la clé');

        await paymentHandler._sendPaymentSummary(sock, sessionId + '@s.whatsapp.net',
            { ...stateService.getData(sessionId), net: 1000, fees: 30, total: 1030 }, sessionId);
        assert.notEqual(stateService.getData(sessionId, 'idempotency_key'), keys[0]);
        stateService.clearState(sessionId);
    });
});
