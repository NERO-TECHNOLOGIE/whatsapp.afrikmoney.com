import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import projectHandler from '../../src/handlers/ProjectHandler.js';
import stateService from '../../src/services/StateService.js';
import projectService from '../../src/services/ProjectService.js';
import merchantService from '../../src/services/MerchantService.js';

import { createMockSock, lastText, uniquePhone } from './_helpers.js';

/** Drives the handler through merchant-code -> service -> name -> target so
 *  each test can start directly at the step it wants to exercise. */
async function reachTargetStep(t, { serviceFee = 0 } = {}) {
    const sessionId = uniquePhone();
    const { sock, sent } = createMockSock();
    const fullId = sessionId + '@s.whatsapp.net';

    t.mock.method(merchantService, 'checkMerchant', async () => ({
        id: 'merchant_1',
        company_name: 'Shop Test',
        service_fee: serviceFee,
        services: [{ id: 'svc_1', name: 'Abonnement Premium' }]
    }));

    stateService.setState(sessionId, 'create_project', 'merchant_code');
    await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', 'SHOP01', sessionId);
    await projectHandler.handleProjectCreation(sock, fullId, 'service', '1', sessionId);

    return { sessionId, sock, sent, fullId };
}

async function reachInstallmentStep(t, targetAmountText, opts) {
    const ctx = await reachTargetStep(t, opts);
    await projectHandler.handleProjectCreation(ctx.sock, ctx.fullId, 'target', targetAmountText, ctx.sessionId);
    await projectHandler.handleProjectCreation(ctx.sock, ctx.fullId, 'frequency', '3', ctx.sessionId); // monthly
    return ctx;
}

describe('ProjectHandler — installment amount vs total amount (the reported bug)', () => {
    test('rejects an installment amount greater than the total target amount', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '1');

        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '8', sessionId);

        const msg = lastText(sent);
        assert.match(msg, /ne peut pas dépasser/i);
        assert.match(msg, /1 FCFA/);

        // Must stay on the installment step — not silently advance to confirmation.
        assert.equal(stateService.getCurrentStep(sessionId), 'installment');
        assert.equal(stateService.getData(sessionId, 'amount'), null);
    });

    test('accepts an installment amount equal to the total target amount (single payment)', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '100');

        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '100', sessionId);

        assert.equal(stateService.getCurrentStep(sessionId), 'confirmation');
        assert.equal(stateService.getData(sessionId, 'amount'), 100);
        assert.match(lastText(sent), /Récapitulatif du projet/);
    });

    test('accepts an installment amount smaller than the total target amount', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '1000');

        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '250', sessionId);

        assert.equal(stateService.getCurrentStep(sessionId), 'confirmation');
        const recap = lastText(sent);
        assert.match(recap, /Versements prévus : \*4\*/);
    });

    test('still rejects a non-numeric / zero installment before the total-amount check', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '500');

        await projectHandler.handleProjectCreation(sock, fullId, 'installment', 'abc', sessionId);
        assert.match(lastText(sent), /montant de versement valide/i);

        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '0', sessionId);
        assert.match(lastText(sent), /montant de versement valide/i);

        assert.equal(stateService.getCurrentStep(sessionId), 'installment');
    });

    test('the created project is never sent to the API with an installment above the target', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '1');

        let createCalled = false;
        t.mock.method(projectService, 'createProject', async (payload) => {
            createCalled = true;
            return { id: 'proj_1' };
        });

        // Attacker/careless user tries an over-large installment first.
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '8', sessionId);
        assert.equal(createCalled, false);

        // Then corrects it — flow should now proceed normally.
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '1', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', '1', sessionId);

        assert.equal(createCalled, true);
    });
});

describe('ProjectHandler — full creation flow', () => {
    test('invalid merchant code says the merchant doesn\'t exist and offers a link to register', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'create_project', 'merchant_code');

        t.mock.method(merchantService, 'checkMerchant', async () => { throw new Error('Code marchand invalide'); });
        await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', 'NOPE', sessionId);

        const text = lastText(sent);
        assert.match(text, /n'existe pas/);
        assert.match(text, /wa\.me\//);
        assert.equal(stateService.getCurrentStep(sessionId), 'merchant_code');
    });

    test('rejects an out-of-range service selection', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        t.mock.method(merchantService, 'checkMerchant', async () => ({
            id: 'm1', company_name: 'Shop', service_fee: 0,
            services: [{ id: 's1', name: 'Only Service' }]
        }));

        stateService.setState(sessionId, 'create_project', 'merchant_code');
        await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', 'SHOP', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'service', '99', sessionId);

        assert.match(lastText(sent), /Choix invalide/);
        assert.equal(stateService.getCurrentStep(sessionId), 'service');
    });

    test('rejects an invalid total target amount', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachTargetStep(t);
        await projectHandler.handleProjectCreation(sock, fullId, 'target', '0', sessionId);
        assert.match(lastText(sent), /montant total valide/i);
        assert.equal(stateService.getCurrentStep(sessionId), 'target');
    });

    test('rejects an invalid frequency choice', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachTargetStep(t);
        await projectHandler.handleProjectCreation(sock, fullId, 'target', '1000', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'frequency', '9', sessionId);
        assert.match(lastText(sent), /Choix invalide/);
    });

    test('recap computes the number of installments and fees correctly', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '1000');
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '300', sessionId);

        const recap = lastText(sent);
        // ceil(1000/300) = 4 installments
        assert.match(recap, /Versements prévus : \*4\*/);
        // flat 3% platform fee: 300 * 3% = 9 -> total 309
        assert.match(recap, /309 FCFA/);
    });

    test('confirmation: "0" cancels without creating the project', async (t) => {
        const { sock, sessionId, fullId } = await reachInstallmentStep(t, '500');
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '250', sessionId);

        let createCalled = false;
        t.mock.method(projectService, 'createProject', async () => { createCalled = true; return {}; });

        const result = await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', '0', sessionId);
        assert.equal(result, null);
        assert.equal(createCalled, false);
    });

    test('confirmation: invalid text re-prompts instead of creating', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '500');
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '250', sessionId);

        await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', 'yes please', sessionId);
        assert.match(lastText(sent), /Tapez 1 pour confirmer/);
    });

    test('confirmation: "1" creates the project via the API and shows success recap', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '500');
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '250', sessionId);

        t.mock.method(projectService, 'createProject', async (payload, whatsappId) => {
            assert.equal(payload.target_amount, 500);
            assert.equal(payload.amount, 250);
            return { id: 'proj_42' };
        });

        await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', '1', sessionId);
        assert.match(lastText(sent), /Projet créé avec succès/);
        assert.equal(stateService.getData(sessionId, 'selected_project')?.id, 'proj_42');
    });

    test('confirmation: API failure surfaces the error message', async (t) => {
        const { sock, sent, sessionId, fullId } = await reachInstallmentStep(t, '500');
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '250', sessionId);

        t.mock.method(projectService, 'createProject', async () => { throw new Error('Backend down'); });

        await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', '1', sessionId);
        assert.match(lastText(sent), /Echec de la creation du projet : Backend down/);
    });
});

describe('ProjectHandler — projects list & details', () => {
    test('showProjects filters out completed projects', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        t.mock.method(projectService, 'getProjects', async () => ([
            { id: 1, name: 'Done', current_amount: 100, target_amount: 100, is_paid: true, created_at: '2026-01-01' },
            { id: 2, name: 'Ongoing', current_amount: 20, target_amount: 100, is_paid: false, created_at: '2026-02-01' }
        ]));

        await projectHandler.showProjects(sock, fullId, sessionId);
        const cached = stateService.getData(sessionId, 'cached_projects');
        assert.equal(cached.length, 1);
        assert.equal(cached[0].name, 'Ongoing');
    });

    test('showProjects with an empty list offers project creation', async (t) => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        t.mock.method(projectService, 'getProjects', async () => ([]));
        await projectHandler.showProjects(sock, fullId, sessionId);

        assert.match(lastText(sent), /aucun projet/i);
        assert.equal(stateService.getCurrentFlow(sessionId), 'main_menu');
    });

    test('handleProjectListSelection rejects an out-of-range index', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        stateService.setState(sessionId, 'projects_list', 'selection');
        stateService.addData(sessionId, 'cached_projects', [{ id: 1 }]);

        await projectHandler.handleProjectListSelection(sock, fullId, '5', sessionId);
        assert.match(lastText(sent), /Choix invalide/);
    });

    test('showProjectDetails displays amount due and next-payment info', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        const project = {
            id: 7, client_name: 'John', company: { name: 'Shop' }, description: 'Sub',
            current_amount: 250, target_amount: 500, amount: 250, next_payment: '2026-09-01'
        };
        await projectHandler.showProjectDetails(sock, fullId, project, sessionId);

        const text = lastText(sent);
        assert.match(text, /250 FCFA/);
        assert.match(text, /payer l'échéance maintenant/);
    });

    test('showProjectDetails warns about a late-payment penalty when the plan has one', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        const project = {
            id: 7, client_name: 'John', company: { name: 'Shop' }, description: 'Sub',
            current_amount: 250, target_amount: 500, amount: 250, next_payment: '2026-09-01',
            total_penalty: 500, overdue_installments_count: 2
        };
        await projectHandler.showProjectDetails(sock, fullId, project, sessionId);

        const text = lastText(sent);
        assert.match(text, /Pénalité de retard/);
        assert.match(text, /\+500 FCFA/);
        assert.match(text, /2 échéances impayées/);
    });

    test('showProjectDetails shows no penalty line when there is none', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        const project = {
            id: 7, client_name: 'John', company: { name: 'Shop' }, description: 'Sub',
            current_amount: 250, target_amount: 500, amount: 250, next_payment: '2026-09-01',
            total_penalty: 0, overdue_installments_count: 0
        };
        await projectHandler.showProjectDetails(sock, fullId, project, sessionId);

        assert.doesNotMatch(lastText(sent), /Pénalité/);
    });

    test('handleProjectDetails routes "1" to the plan payment flow and "0" to main menu', async () => {
        const sessionId = uniquePhone();
        const { sock } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        const project = {
            id: 7, company: { merchant_code: 'C1', id: 'm1', name: 'Shop', merchant_phone: '229000', service_fee: 0 },
            current_amount: 0, target_amount: 500, amount: 250, name: 'Plan A',
            total_penalty: 100, overdue_installments_count: 1
        };
        stateService.addData(sessionId, 'selected_project', project);
        stateService.setState(sessionId, 'project_details', 'options');

        await projectHandler.handleProjectDetails(sock, fullId, '1', sessionId);
        assert.equal(stateService.getCurrentStep(sessionId), 'source');
        assert.equal(stateService.getData(sessionId, 'amount'), 250);
        assert.equal(stateService.getData(sessionId, 'total_penalty'), 100);
        assert.equal(stateService.getData(sessionId, 'overdue_installments_count'), 1);

        const result = await projectHandler.handleProjectDetails(sock, fullId, '0', sessionId);
        assert.equal(result, null);
    });

    test('handleProjectDetails blocks payment on a completed project', async () => {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';

        const project = { id: 1, current_amount: 500, target_amount: 500 };
        stateService.addData(sessionId, 'selected_project', project);
        stateService.setState(sessionId, 'project_details', 'options');

        await projectHandler.handleProjectDetails(sock, fullId, '1', sessionId);
        assert.match(lastText(sent), /deja termine/);
    });
});

describe('ProjectHandler — plan vers un bénéficiaire (numéro MTN, sans compte marchand)', () => {
    function start() {
        const sessionId = uniquePhone();
        const { sock, sent } = createMockSock();
        const fullId = sessionId + '@s.whatsapp.net';
        stateService.setState(sessionId, 'create_project', 'merchant_code');
        return { sessionId, sock, sent, fullId };
    }

    for (const bad of ['22967030967', '0167030967', '229016703096', '22901670309670']) {
        test(`refuse le format ${bad} et reste sur l'étape`, async (t) => {
            const { sessionId, sock, sent, fullId } = start();
            const check = t.mock.method(merchantService, 'checkMerchant', async () => ({}));

            await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', bad, sessionId);

            assert.match(lastText(sent), /2290167030967/);
            assert.equal(stateService.getCurrentStep(sessionId), 'merchant_code');
            assert.equal(stateService.getData(sessionId, 'beneficiary_phone'), null);
            assert.equal(check.mock.callCount(), 0, 'un numéro ne doit pas être cherché comme code marchand');
        });
    }

    test('accepte 2290167030967 (espaces tolérés), sans appeler checkMerchant', async (t) => {
        const { sessionId, sock, sent, fullId } = start();
        const check = t.mock.method(merchantService, 'checkMerchant', async () => ({}));

        await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', '229 01 67 03 09 67', sessionId);

        assert.equal(stateService.getData(sessionId, 'beneficiary_phone'), '2290167030967');
        assert.equal(stateService.getCurrentStep(sessionId), 'name');
        assert.match(lastText(sent), /Bénéficiaire : 2290167030967/);
        assert.equal(check.mock.callCount(), 0);
    });

    test('un code marchand de 6 chiffres suit toujours le parcours marchand', async (t) => {
        const { sessionId, sock, fullId } = start();
        const check = t.mock.method(merchantService, 'checkMerchant', async () => ({
            id: 'm1', company_name: 'Shop', services: [{ id: 's1', name: 'Svc' }]
        }));

        await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', '564856', sessionId);

        assert.equal(check.mock.callCount(), 1);
        assert.equal(stateService.getData(sessionId, 'beneficiary_phone'), null);
    });

    test('envoie beneficiary_phone (et aucun company_code) à la création', async (t) => {
        const { sessionId, sock, sent, fullId } = start();
        const create = t.mock.method(projectService, 'createProject', async () => ({ data: { id: 'plan_1' } }));

        await projectHandler.handleProjectCreation(sock, fullId, 'merchant_code', '2290167030967', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'name', 'Loyer', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'target', '30000', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'frequency', '3', sessionId);
        await projectHandler.handleProjectCreation(sock, fullId, 'installment', '10000', sessionId);
        assert.match(lastText(sent), /Bénéficiaire : \*2290167030967\*/);
        await projectHandler.handleProjectCreation(sock, fullId, 'confirmation', '1', sessionId);

        const payload = create.mock.calls[0].arguments[0];
        assert.equal(payload.beneficiary_phone, '2290167030967');
        assert.equal(payload.company_code, undefined);
        assert.equal(payload.target_amount, 30000);
    });

    test("le paiement d'échéance ne propose que MTN", async () => {
        const { sessionId, sock, sent, fullId } = start();
        stateService.setState(sessionId, 'project_details', 'options');
        stateService.addData(sessionId, 'selected_project', {
            id: 'plan_1', name: 'Loyer', amount: 10000, current_amount: 0, target_amount: 30000,
            beneficiary_phone: '2290167030967', company: null
        });

        await projectHandler.handleProjectDetails(sock, fullId, '1', sessionId);

        const text = lastText(sent);
        assert.match(text, /uniquement par \*MTN/);
        assert.doesNotMatch(JSON.stringify(sent[sent.length - 1].content), /FLOOZ|CELTIIS/);
        assert.equal(stateService.getData(sessionId, 'merchant_name'), 'Bénéficiaire 2290167030967');
    });
});
