const { test, expect } = require('@playwright/test');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const title = 'Desenvolvedor backend de integração';
const password = 'recruitment-e2e-passphrase';
let dir;
let db;
let server;
let baseUrl;

test.beforeAll(async ({ request }) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recruitment-e2e-'));
  process.env.DATABASE_DIR = dir;
  process.env.DATABASE_PATH = path.join(dir, 'test.sqlite');
  process.env.JWT_SECRET = 'local-browser-tests-only-0123456789';
  const { app, db: database, initializeDatabase, provisionCompany } = require('../server.js');
  db = database;
  await initializeDatabase();
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const credentials = { email: 'empresa@example.test', password };
  const register = await request.post(baseUrl + '/api/register', { data: { ...credentials, name: 'Empresa de Teste', role: 'candidate' } });
  expect(register.status()).toBe(201);
  await provisionCompany(credentials.email, 'Empresa de Teste');
  const login = await request.post(baseUrl + '/api/login', { data: credentials });
  expect(login.status()).toBe(200);
  const { token } = await login.json();
  const posted = await request.post(baseUrl + '/api/jobs', {
    headers: { Authorization: 'Bearer ' + token },
    data: { title, location: 'Natal', type: 'fulltime', description: 'Integração de serviços.' },
  });
  expect(posted.status()).toBe(201);
});

test.afterAll(async () => {
  if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (db) await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('candidato encontra, salva e acompanha a candidatura à vaga publicada', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByRole('button', { name: /cadastre-se/i }).click();
  await page.getByLabel('Nome completo').fill('Candidata Exemplo');
  await page.getByLabel('E-mail').fill('candidata@example.test');
  await page.getByLabel('Senha').fill(password);
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.locator('#profile-name')).toContainText('Candidata Exemplo');

  await page.getByLabel('Cargo, empresa ou local').fill(title);
  await page.locator('#job-filter-form').getByRole('button', { name: 'Buscar' }).click();
  const job = page.locator('#jobs .job').filter({ hasText: title });
  await expect(job).toBeVisible();
  await job.getByRole('button', { name: 'Salvar vaga' }).click();
  await expect(page.locator('#saved-jobs')).toContainText(title);
  // General-catalog and private-favorites controls have distinct accessible names.
  await expect(page.getByLabel('Cargo, empresa ou local')).toHaveCount(1);
  await expect(page.getByLabel('Tipo de contrato')).toHaveCount(1);
  const savedSearch = page.getByLabel('Buscar nos favoritos por título, organização ou região', { exact: true });
  const savedType = page.getByLabel('Contrato das vagas salvas', { exact: true });
  await expect(savedSearch).toBeEnabled();
  await savedSearch.fill('sem resultado fictício');
  await expect(page.locator('#saved-job-count')).toHaveText('0 de 1 vagas salvas.');
  await savedSearch.fill(title);
  await savedType.selectOption('internship');
  await expect(page.locator('#saved-job-count')).toHaveText('0 de 1 vagas salvas.');
  await savedType.selectOption('fulltime');
  await expect(page.locator('#saved-job-count')).toHaveText('1 de 1 vagas salvas.');
  await page.locator('#clear-saved-job-search').click();
  await expect(savedSearch).toHaveValue('');
  await expect(savedType).toHaveValue('');
  await expect(page.locator('#saved-jobs')).toContainText(title);

  await job.getByRole('button', { name: 'Candidatar-se' }).click();
  await expect(page.locator('#jobs-status')).toHaveText('Candidatura enviada com sucesso.');
  await page.getByRole('button', { name: 'Minhas candidaturas' }).click();
  await expect(page.locator('#applications')).toContainText(title);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Baixar meus dados' }).click();
  const download = await downloaded;
  const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
  expect(exported.profile.email).toBe('candidata@example.test');
  expect(exported.applications.map(item => item.jobTitle)).toContain(title);
  expect(exported.savedJobs).toHaveLength(1);
  await page.getByRole('button', { name: 'Sair da conta' }).click();
  await expect(page.locator('#applications-section')).toBeHidden();
  await expect(page.getByLabel('E-mail')).toHaveValue('');
  await expect(page.getByLabel('Nome completo')).toHaveValue('');
  await expect(page.getByLabel('Senha')).toHaveValue('');
});

test('envio pendente não duplica candidatura entre vagas abertas e salvas', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByRole('button', { name: /cadastre-se/i }).click();
  await page.getByLabel('Nome completo').fill('Pessoa Fictícia');
  await page.getByLabel('E-mail').fill('envio-pendente@example.test');
  await page.getByLabel('Senha').fill(password);
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.locator('#profile-name')).toHaveText('Pessoa Fictícia');

  const jobs = page.locator('#jobs .job').filter({ hasText: title });
  const saved = page.locator('#saved-jobs .job').filter({ hasText: title });
  await jobs.getByRole('button', { name: 'Salvar vaga' }).click();
  const mainApply = jobs.getByRole('button', { name: 'Candidatar-se' });
  const savedApply = saved.getByRole('button', { name: 'Candidatar-se' });
  await expect(savedApply).toBeVisible();

  let attempts = 0;
  let release;
  const firstResponse = new Promise(resolve => { release = resolve; });
  await page.route('**/api/applications', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    if (++attempts === 1) {
      await firstResponse;
      return route.fulfill({ status: 503, json: { message: 'Falha temporária de teste.' } });
    }
    return route.continue();
  });

  try {
    await mainApply.click();
    await expect.poll(() => attempts).toBe(1);
    await expect(mainApply).toBeDisabled();
    await expect(savedApply).toBeDisabled();

    // Aciona o handler diretamente para testar a guarda além do estado visual.
    await savedApply.dispatchEvent('click');
    await page.locator('#job-filter-form').getByRole('button', { name: 'Buscar' }).click();
    await expect(mainApply).toBeDisabled();
    await mainApply.dispatchEvent('click');
    expect(attempts).toBe(1);
  } finally {
    release();
  }

  await expect(page.locator('#jobs-status')).toHaveText('Falha temporária de teste.');
  await expect(mainApply).toBeEnabled();
  await expect(savedApply).toBeEnabled();
  await savedApply.click();
  await expect(page.locator('#saved-jobs-status')).toHaveText('Candidatura enviada com sucesso.');
  await expect(page.locator('#applications .application').filter({ hasText: title })).toHaveCount(1);
  expect(attempts).toBe(2);
});

test('recupera candidatura gravada quando a confirmação se perde', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByRole('button', { name: /cadastre-se/i }).click();
  await page.getByLabel('Nome completo').fill('Pessoa de Recuperação Fictícia');
  await page.getByLabel('E-mail').fill('revisao-local@example.test');
  await page.getByLabel('Senha').fill(password);
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.locator('#applications')).toContainText('Você ainda não enviou candidaturas.');
  const job = page.locator('#jobs .job').filter({ hasText: title });
  const apply = job.getByRole('button', { name: 'Candidatar-se' });

  let posts = 0;
  let reads = 0;
  await page.route('**/api/applications', async route => {
    if (route.request().method() !== 'POST') {
      reads++;
      return route.continue();
    }
    posts++;
    if (posts === 1) {
      const recorded = await route.fetch();
      expect(recorded.status()).toBe(201);
      return route.abort('failed');
    }
    if (posts === 2) {
      return route.fulfill({ status: 409, json: { code: 'OTHER_CONFLICT', message: 'Conflito fictício não relacionado.' } });
    }
    return route.continue();
  });

  await apply.click();
  await expect.poll(() => posts).toBe(1);
  await expect(apply).toBeEnabled();
  await expect(page.locator('#applications .application')).toHaveCount(0);

  await apply.click();
  await expect(page.locator('#jobs-status')).toHaveText('Conflito fictício não relacionado.');
  expect(reads).toBe(0);

  await apply.click();
  await expect(page.locator('#jobs-status')).toHaveText('Você já se candidatou a esta vaga.');
  await expect(page.locator('#applications .application').filter({ hasText: title })).toHaveCount(1);
  expect(posts).toBe(3);
  expect(reads).toBe(1);
});

test('perda da lista de salvos bloqueia novas alterações até atualização', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByRole('button', { name: /cadastre-se/i }).click();
  await page.getByLabel('Nome completo').fill('Pessoa Fictícia de Teste');
  await page.getByLabel('E-mail').fill('salvos-retry@example.test');
  await page.getByLabel('Senha').fill(password);
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.locator('#profile-name')).toHaveText('Pessoa Fictícia de Teste');
  await expect(page.locator('#saved-jobs')).toContainText('Você ainda não salvou nenhuma vaga.');
  const job = page.locator('#jobs .job').filter({ hasText: title });
  await expect(job.getByRole('button', { name: 'Salvar vaga' })).toBeEnabled();
  let failNext = true;
  await page.route('**/api/saved-jobs', async route => {
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { message: 'Falha fictícia' } });
    }
    return route.continue();
  });
  await job.getByRole('button', { name: 'Salvar vaga' }).click();
  await expect(job.getByRole('button', { name: 'Atualize vagas salvas' })).toBeDisabled();
  await expect(page.locator('#saved-jobs-status')).toContainText('Não foi possível atualizar');
  await expect(page.locator('#jobs-status')).toHaveText('Vaga salva na sua conta.');
  await page.getByRole('button', { name: 'Vagas salvas', exact: true }).click();
  await expect(job.getByRole('button', { name: 'Remover dos salvos' })).toBeEnabled();
  await expect(page.locator('#saved-jobs')).toContainText(title);
  await expect(page.locator('#saved-jobs-status')).toHaveText('');
});

test('confirmação de alteração perdida exige reconciliar salvos antes de editar novamente', async ({ page }) => {
  await page.goto(baseUrl);
  await page.getByRole('button', { name: /cadastre-se/i }).click();
  await page.getByLabel('Nome completo').fill('Pessoa Fictícia de Reconciliação');
  await page.getByLabel('E-mail').fill('reconciliar@example.test');
  await page.getByLabel('Senha').fill(password);
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await expect(page.locator('#saved-jobs')).toContainText('Você ainda não salvou nenhuma vaga.');
  const job = page.locator('#jobs .job').filter({ hasText: title });
  let writes = 0;
  await page.route('**/api/saved-jobs/*', async route => {
    if (!['PUT', 'DELETE'].includes(route.request().method())) return route.continue();
    writes++;
    const recorded = await route.fetch();
    expect(recorded.ok()).toBe(true);
    return route.abort('failed');
  });
  await job.getByRole('button', { name: 'Salvar vaga' }).click();
  await expect(job.getByRole('button', { name: 'Atualize vagas salvas' })).toBeDisabled();
  expect(writes).toBe(1);
  await page.getByRole('button', { name: 'Vagas salvas', exact: true }).click();
  await expect(job.getByRole('button', { name: 'Remover dos salvos' })).toBeEnabled();
  await job.getByRole('button', { name: 'Remover dos salvos' }).click();
  await expect(job.getByRole('button', { name: 'Atualize vagas salvas' })).toBeDisabled();
  expect(writes).toBe(2);
  await page.getByRole('button', { name: 'Vagas salvas', exact: true }).click();
  await expect(job.getByRole('button', { name: 'Salvar vaga' })).toBeEnabled();
  await expect(page.locator('#saved-jobs')).toContainText('Você ainda não salvou nenhuma vaga.');
});

test('catálogo oferece acesso a todas as vagas paginadas e retenta a mesma página', async ({ page }) => {
  const marker = 'Paginação fictícia E2E';
  await new Promise((resolve, reject) => db.run(
    `WITH RECURSIVE fixture(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM fixture WHERE i<51)
     INSERT INTO jobs(title, company, location, type, typeLabel, description, short)
     SELECT ? || ' ' || printf('%02d', i), 'Empresa fictícia', 'Local fictício', 'contract',
            'Contrato', 'Descrição fictícia', 'Resumo de teste' FROM fixture`, [marker],
    error => error ? reject(error) : resolve()
  ));
  try {
    for (const width of [390, 1366]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(baseUrl);
      await page.getByLabel('Cargo, empresa ou local').fill(marker);
      await page.getByLabel('Tipo de contrato').selectOption('contract');
      await page.locator('#job-filter-form').getByRole('button', { name: 'Buscar' }).click();
      const status = page.locator('#jobs-page-status');
      const previous = page.getByRole('button', { name: 'Anterior', exact: true });
      const next = page.getByRole('button', { name: 'Próxima', exact: true });
      await expect(status).toHaveText('Mostrando 1–50 de 51 vagas.');
      await expect(page.locator('#jobs .job')).toHaveCount(50);
      await expect(page.locator('#jobs .job').first()).toContainText(marker + ' 51');
      await expect(previous).toBeDisabled();
      let failNext = true;
      const paginationFailure = async route => {
        if (failNext && new URL(route.request().url()).searchParams.get('offset') === '50') {
          failNext = false;
          return route.fulfill({ status: 503, json: { message: 'Falha fictícia de paginação.' } });
        }
        return route.continue();
      };
      await page.route('**/api/jobs?*', paginationFailure);
      await next.focus();
      await page.keyboard.press('Enter');
      await expect(status).toHaveText('Não foi possível carregar esta página de vagas.');
      await expect(page.getByRole('button', { name: 'Tentar novamente' })).toBeVisible();
      await page.getByRole('button', { name: 'Tentar novamente' }).click();
      await expect(status).toHaveText('Mostrando 51–51 de 51 vagas.');
      await expect(status).toBeFocused();
      await expect(page.locator('#jobs .job')).toHaveCount(1);
      await expect(page.locator('#jobs .job')).toContainText(marker + ' 01');
      await expect(next).toBeDisabled();
      await expect(previous).toBeEnabled();
      await page.getByRole('button', { name: 'Atualizar vagas' }).click();
      await expect(status).toHaveText('Mostrando 51–51 de 51 vagas.');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await previous.click();
      await expect(status).toHaveText('Mostrando 1–50 de 51 vagas.');
      await expect(status).toBeFocused();
      await page.getByLabel('Cargo, empresa ou local').fill('sem resultado fictício');
      await page.locator('#job-filter-form').getByRole('button', { name: 'Buscar' }).click();
      await expect(status).toHaveText('0 vagas.');
      await expect(page.locator('#jobs-pager')).toBeHidden();
      await page.unroute('**/api/jobs?*', paginationFailure);
    }
  } finally {
    await new Promise((resolve, reject) => db.run('DELETE FROM jobs WHERE title LIKE ?', [marker + '%'],
      error => error ? reject(error) : resolve()));
  }
});
