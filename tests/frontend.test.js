const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const html = readFileSync(join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];

function createPage() {
  const elements = new Map();
  const requests = [];
  function element(id) {
    if (!elements.has(id)) {
      const classes = new Set(['saved-jobs-section', 'applications-section', 'profile-panel', 'name-field'].includes(id) ? ['hidden'] : []);
      const item = {
        value: '', textContent: '', innerHTML: '', handlers: {}, buttons: {}, attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        focus() { this.focused = true; },
        classList: {
          add(name) { classes.add(name); },
          remove(name) { classes.delete(name); },
          contains(name) { return classes.has(name); },
          toggle(name, force) {
            if (force === undefined ? !classes.has(name) : force) classes.add(name);
            else classes.delete(name);
          }
        },
        addEventListener(name, handler) { this.handlers[name] = handler; },
        querySelectorAll(selector) {
          const wanted = selector.slice(1);
          const buttons = [];
          for (const match of this.innerHTML.matchAll(/<button\b([^>]*)>/g)) {
            const names = match[1].match(/\bclass="([^"]+)"/)?.[1]?.split(/\s+/) || [];
            const jobId = match[1].match(/\bdata-job-id="(\d+)"/)?.[1];
            if (names.includes(wanted) && jobId) {
              buttons.push({ dataset: { jobId }, handlers: {}, attributes: {},
                setAttribute(name, value) { this.attributes[name] = value; },
                removeAttribute(name) { delete this.attributes[name]; },
                addEventListener(name, handler) { this.handlers[name] = handler; } });
            }
          }
          this.buttons[selector] = buttons;
          return buttons;
        },
        scrollIntoView() {}
      };
      elements.set(id, item);
    }
    return elements.get(id);
  }
  element('job-filter-form').reset = () => {
    element('job-search-text').value = '';
    element('job-type').value = '';
  };
  const fetch = (url, options = {}) => new Promise(resolve => requests.push({ url, options, resolve }));
  vm.runInNewContext(script, {
    document: {
      getElementById: element,
      querySelectorAll(selector) {
        return ['jobs', 'saved-jobs'].flatMap(id => element(id).querySelectorAll(selector));
      }
    }, fetch, URLSearchParams, Date
  });
  return {
    element,
    requests,
    reply(index, payload, ok = true, status = ok ? 200 : 400, metadata) {
      const query = new URL(requests[index].url, 'http://localhost').searchParams;
      const headers = metadata || { 'x-total-count': String(Array.isArray(payload) ? payload.length : 0),
        'x-page-limit': '50', 'x-page-offset': query.get('offset') || '0' };
      requests[index].resolve({ ok, status, headers: { get: name => headers[name] ?? null }, json: async () => payload });
    }
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('busca combina filtros, atualiza e permite limpar', async () => {
  for (const id of ['job-filter-form', 'job-search-text', 'job-type', 'clear-job-filters']) {
    assert.ok(html.includes('id="' + id + '"'), 'form element should exist: ' + id);
  }
  const page = createPage();
  assert.equal(page.requests[0].url, '/api/jobs');
  page.reply(0, []);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nenhuma vaga disponível/);

  page.element('job-search-text').value = '  Java & remoto  ';
  page.element('job-type').value = 'internship';
  let prevented = false;
  page.element('job-filter-form').handlers.submit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const search = new URL(page.requests[1].url, 'http://localhost');
  assert.equal(search.searchParams.get('q'), 'Java & remoto');
  assert.equal(search.searchParams.get('type'), 'internship');
  page.reply(1, [{ id: 1, title: '<script>alert(1)</script>', company: 'Exemplo', location: 'Remoto', type: 'internship' }]);
  await flush();
  assert.match(page.element('jobs').innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(page.element('jobs').innerHTML, /<script>/);

  page.element('refresh-jobs').handlers.click();
  assert.equal(page.requests[2].url, page.requests[1].url);
  page.reply(2, []);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nenhuma vaga encontrada para esses filtros/);

  page.element('clear-job-filters').handlers.click();
  assert.equal(page.requests[3].url, '/api/jobs');
  assert.equal(page.element('job-search-text').value, '');
  assert.equal(page.element('job-type').value, '');
  page.reply(3, []);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nenhuma vaga disponível/);
});

test('erro na busca permite tentar novamente com os mesmos filtros', async () => {
  const page = createPage();
  page.reply(0, []);
  await flush();
  page.element('job-search-text').value = 'remoto';
  page.element('job-filter-form').handlers.submit({ preventDefault() {} });
  page.reply(1, { message: '<erro> temporário' }, false);
  await flush();
  assert.match(page.element('jobs').innerHTML, /&lt;erro&gt; temporário/);
  page.element('retry-jobs').handlers.click();
  assert.equal(page.requests[2].url, page.requests[1].url);
  page.reply(2, []);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nenhuma vaga encontrada/);
});

test('uma resposta antiga não substitui o resultado da busca mais recente', async () => {
  const page = createPage();
  page.element('job-search-text').value = 'java';
  page.element('job-filter-form').handlers.submit({ preventDefault() {} });
  page.reply(1, [{ id: 2, title: 'Nova vaga', company: 'Exemplo', location: 'Natal', type: 'fulltime' }]);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nova vaga/);
  page.reply(0, [{ id: 3, title: 'Resultado antigo', company: 'Exemplo', location: 'Natal', type: 'fulltime' }]);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Nova vaga/);
  assert.doesNotMatch(page.element('jobs').innerHTML, /Resultado antigo/);
});

async function loginCandidate(page, job) {
  page.reply(0, [job]);
  await flush();
  page.element('email').value = 'ana@example.com';
  page.element('password').value = 'password123';
  const login = page.element('auth-form').handlers.submit({ preventDefault() {} });
  assert.equal(page.requests[1].url, '/api/login');
  page.reply(1, { token: 'test-token', user: { id: 1, name: 'Ana', email: 'ana@example.com', role: 'candidate' } });
  await flush();
  const applications = page.requests.findIndex(x => x.url === '/api/applications');
  const saved = page.requests.findIndex(x => x.url === '/api/saved-jobs');
  assert.ok(applications > 0 && saved > 0);
  page.reply(applications, []);
  page.reply(saved, []);
  await flush();
  const jobs = page.requests.findLastIndex(x => x.url === '/api/jobs');
  assert.ok(jobs > saved);
  page.reply(jobs, [job]);
  await login;
}

test('candidato pode salvar e remover vaga na própria conta', async () => {
  for (const id of ['saved-jobs-section', 'saved-jobs', 'nav-saved-jobs', 'jobs-status']) {
    assert.ok(html.includes('id="' + id + '"'), 'element should exist: ' + id);
  }
  const job = { id: 3, title: 'Dev Java', company: 'Exemplo', location: 'Remoto', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, job);

  const save = page.element('jobs').buttons['.save-job'][0].handlers.click();
  const putIndex = page.requests.findIndex(x => x.url === '/api/saved-jobs/3');
  assert.equal(page.requests[putIndex].options.method, 'PUT');
  assert.equal(page.requests[putIndex].options.headers.Authorization, 'Bearer test-token');
  page.reply(putIndex, { jobId: 3, saved: true });
  await flush();
  const reloadIndex = page.requests.findLastIndex(x => x.url === '/api/saved-jobs');
  page.reply(reloadIndex, [job]);
  await save;
  assert.match(page.element('saved-jobs').innerHTML, /Dev Java/);
  assert.match(page.element('jobs').innerHTML, /Remover dos salvos/);
  assert.equal(page.element('saved-jobs-section').classList.contains('hidden'), false);

  const remove = page.element('saved-jobs').buttons['.save-job'][0].handlers.click();
  const deleteIndex = page.requests.findLastIndex(x => x.url === '/api/saved-jobs/3');
  assert.equal(page.requests[deleteIndex].options.method, 'DELETE');
  page.reply(deleteIndex, {});
  await flush();
  const finalReload = page.requests.findLastIndex(x => x.url === '/api/saved-jobs');
  page.reply(finalReload, []);
  await remove;
  assert.match(page.element('saved-jobs').innerHTML, /ainda não salvou/);
  assert.match(page.element('jobs').innerHTML, /Salvar vaga/);
});

test('resposta de salvar atrasada não reaparece após sair da conta', async () => {
  const job = { id: 3, title: 'Dev Java', company: 'Exemplo', location: 'Remoto', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, job);
  const save = page.element('jobs').buttons['.save-job'][0].handlers.click();
  const putIndex = page.requests.findLastIndex(x => x.url === '/api/saved-jobs/3');
  page.element('logout').handlers.click();
  const countAfterLogout = page.requests.length;
  page.reply(putIndex, { jobId: 3, saved: true });
  await save;
  assert.equal(page.requests.length, countAfterLogout);
  assert.equal(page.element('saved-jobs-section').classList.contains('hidden'), true);
  assert.equal(page.element('saved-jobs').textContent, '');
  const jobs = page.requests.findLastIndex(x => x.url === '/api/jobs');
  page.reply(jobs, [job]);
  await flush();
});

test('visitante é orientado a entrar antes de salvar uma vaga', async () => {
  const page = createPage();
  page.reply(0, [{ id: 4, title: 'Vaga', company: 'Exemplo', location: 'Natal', type: 'fulltime' }]);
  await flush();
  await page.element('jobs').buttons['.save-job'][0].handlers.click();
  assert.equal(page.requests.length, 1);
  assert.match(page.element('jobs-status').textContent, /Entre ou crie sua conta/);
});

test('resposta de login anterior não reabre a sessão depois de sair', async () => {
  const page = createPage();
  page.reply(0, []);
  await flush();
  const submit = page.element('auth-form').handlers.submit;
  const first = submit({ preventDefault() {} });
  const latest = submit({ preventDefault() {} });
  page.reply(2, { token: 'current', user: { id: 2, name: 'Ana', email: 'ana@example.com', role: 'candidate' } });
  await flush();
  assert.equal(page.element('profile-name').textContent, 'Ana');
  page.element('logout').handlers.click();

  page.reply(1, { token: 'old', user: { id: 1, name: 'Bruno', email: 'bruno@example.com', role: 'candidate' } });
  page.reply(3, []);
  page.reply(4, []);
  assert.equal(page.requests[5].url, '/api/logout');
  assert.equal(page.requests[5].options.method, 'POST');
  page.reply(5, { ok: true });
  page.reply(6, []);
  await Promise.all([first, latest]);
  assert.equal(page.element('profile-panel').classList.contains('hidden'), true);
  assert.equal(page.element('profile-name').textContent, '');
  assert.match(page.element('auth-status').textContent, /saiu da sua conta/);
  assert.equal(page.requests.length, 7);
});

test('candidatura confirma o envio na lista de vagas mesmo com o formulário de login oculto', async () => {
  const page = createPage();
  await loginCandidate(page, { id: 4, title: 'Vaga', company: 'Exemplo', location: 'Natal', type: 'fulltime' });
  assert.equal(page.element('auth-panel').classList.contains('hidden'), true);
  const apply = page.element('jobs').buttons['.apply'][0].handlers.click();
  const post = page.requests.findIndex(r => r.url === '/api/applications' && r.options.method === 'POST');
  assert.equal(JSON.parse(page.requests[post].options.body).jobId, 4);
  page.reply(post, { id: 22 });
  await flush();
  const refresh = page.requests.findLastIndex(r => r.url === '/api/applications');
  page.reply(refresh, [{ id: 22, jobTitle: 'Vaga', company: 'Exemplo' }]);
  await apply;
  assert.match(page.element('jobs-status').textContent, /Candidatura enviada com sucesso/);
  assert.match(page.element('applications').innerHTML, /candidatura #22/);
});

test('candidatura em vaga salva mostra o erro na própria seção', async () => {
  const job = { id: 4, title: 'Vaga salva', company: 'Exemplo', location: 'Natal', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, job);
  page.element('nav-saved-jobs').handlers.click();
  const saved = page.requests.findLastIndex(r => r.url === '/api/saved-jobs');
  page.reply(saved, [job]);
  await flush();
  const apply = page.element('saved-jobs').buttons['.apply'][0].handlers.click();
  const post = page.requests.findIndex(r => r.url === '/api/applications' && r.options.method === 'POST');
  page.reply(post, { message: 'Você já se candidatou a esta vaga.' }, false, 409);
  await apply;
  assert.match(page.element('saved-jobs-status').textContent, /já se candidatou/);
});

test('resultado antigo não substitui a lista atual de candidaturas', async () => {
  const page = createPage();
  await loginCandidate(page, { id: 4, title: 'Vaga', company: 'Exemplo', location: 'Natal', type: 'fulltime' });
  const openApplications = page.element('nav-applications').handlers.click;
  openApplications();
  openApplications();
  const newest = page.requests.findLastIndex(request => request.url === '/api/applications');
  page.reply(newest, [{ id: 2, jobTitle: 'Vaga atual', company: 'Exemplo' }]);
  await flush();
  page.reply(newest - 1, []);
  await flush();
  assert.match(page.element('applications').innerHTML, /Vaga atual/);
});

test('401 em rota protegida encerra a sessão e orienta novo login', async () => {
  const job = { id: 8, title: 'Dev Python', company: 'Exemplo', location: 'Remoto', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, job);

  page.element('nav-applications').handlers.click();
  const protectedIndex = page.requests.findLastIndex(request => request.url === '/api/applications');
  assert.equal(page.requests[protectedIndex].options.headers.Authorization, 'Bearer test-token');
  page.reply(protectedIndex, { message: 'Token inválido ou expirado.' }, false, 401);
  await flush();

  assert.equal(page.element('auth-panel').classList.contains('hidden'), false);
  assert.equal(page.element('profile-panel').classList.contains('hidden'), true);
  assert.equal(page.element('profile-name').textContent, '');
  assert.equal(page.element('applications-section').classList.contains('hidden'), true);
  assert.match(page.element('auth-status').textContent, /sessão expirou/i);

  const refreshIndex = page.requests.findLastIndex(request => request.url === '/api/jobs');
  assert.ok(refreshIndex > protectedIndex);
  assert.equal(page.requests[refreshIndex].options.headers.Authorization, undefined);
  page.reply(refreshIndex, [job]);
  await flush();
});

test('401 no login informa credenciais inválidas sem acionar expiração de sessão', async () => {
  const page = createPage();
  page.reply(0, []);
  await flush();
  page.element('email').value = 'ana@example.com';
  page.element('password').value = 'senha-errada';
  const login = page.element('auth-form').handlers.submit({ preventDefault() {} });
  page.reply(1, { message: 'Credenciais inválidas.' }, false, 401);
  await login;

  assert.match(page.element('auth-status').textContent, /Credenciais inválidas/);
  assert.equal(page.requests.length, 2);
  assert.equal(page.element('auth-panel').classList.contains('hidden'), false);
});

test('encerrar sessão limpa os campos de identidade e senha do formulário de acesso', async () => {
  const page = createPage();
  await loginCandidate(page, { id: 3, title: 'Exemplo', company: 'Fictícia' });
  page.element('name').value = 'Pessoa Fictícia';
  page.element('password').value = 'temporary-fixture';
  page.element('logout').handlers.click();
  assert.equal(page.element('email').value, '');
  assert.equal(page.element('name').value, '');
  assert.equal(page.element('password').value, '');
  assert.equal(page.element('confirmation-code').value, '');
});

test('exportação antiga deixa de bloquear a nova sessão e não desbloqueia uma exportação atual', async () => {
  const page = createPage();
  await loginCandidate(page, { id: 3, title: 'Exemplo', company: 'Fictícia' });
  const old = page.element('export-profile').handlers.click();
  const oldRequest = page.requests.findLastIndex(r => r.url.startsWith('/api/privacy/export'));
  assert.equal(page.element('export-profile').disabled, true);
  page.element('logout').handlers.click();
  assert.equal(page.element('export-profile').disabled, false);
  page.reply(page.requests.findLastIndex(r => r.url === '/api/logout'), {});
  page.reply(page.requests.findLastIndex(r => r.url === '/api/jobs'), []);
  await flush();
  const login = page.element('auth-form').handlers.submit({ preventDefault() {} });
  page.reply(page.requests.findLastIndex(r => r.url === '/api/login'), {token:'second', user:{id:2,name:'Segunda pessoa fictícia',email:'second@example.test',role:'candidate'}});
  await flush();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), []);
  page.reply(page.requests.findLastIndex(r => r.url === '/api/applications'), []);
  await flush();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/jobs'), []);
  await login;
  const current = page.element('export-profile').handlers.click();
  const currentRequest = page.requests.findLastIndex(r => r.url.startsWith('/api/privacy/export'));
  page.reply(oldRequest, { message:'Erro antigo' }, false);
  await old;
  assert.equal(page.element('export-profile').disabled, true);
  assert.equal(page.element('profile-status').textContent, 'Preparando seus dados…');
  page.reply(currentRequest, {message:'Falha fictícia atual'}, false);
  await current;
  assert.equal(page.element('export-profile').disabled, false);
  assert.equal(page.element('profile-status').textContent, 'Falha fictícia atual');
});

test('falha na atualização de vagas salvas impede comandos sobre estado desconhecido até nova consulta', async () => {
  const job = { id: 3, title: 'Vaga fictícia', company: 'Exemplo', location: 'Natal' };
  const page = createPage();
  await loginCandidate(page, job);
  // The save was confirmed, but reloading the collection failed.
  const save = page.element('jobs').buttons['.save-job'][0].handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs/3'), { jobId: 3, saved: true });
  await flush();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), { message: 'Falha fictícia' }, false, 503);
  await save;
  assert.match(page.element('jobs').innerHTML, /class="btn ghost save-job"[^>]* disabled/);
  assert.match(page.element('saved-jobs-status').textContent, /atualizar/i);
  const count = page.requests.length;
  await page.element('jobs').buttons['.save-job'][0].handlers.click();
  assert.equal(page.requests.length, count);
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [job]);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Remover dos salvos/);
  assert.doesNotMatch(page.element('jobs').innerHTML, /class="btn ghost save-job"[^>]* disabled/);
  assert.equal(page.element('saved-jobs-status').textContent, '');
});

test('alteração de salvos sem confirmação invalida até consulta anterior pendente', async () => {
  const job = { id: 3, title: 'Vaga fictícia', company: 'Exemplo', location: 'Natal' };
  const page = createPage();
  await loginCandidate(page, job);
  const save = page.element('jobs').buttons['.save-job'][0].handlers.click();
  const mutation = page.requests.findLastIndex(r => r.url === '/api/saved-jobs/3');
  page.element('nav-saved-jobs').handlers.click();
  const staleRead = page.requests.findLastIndex(r => r.url === '/api/saved-jobs');
  page.reply(mutation, { message: 'Confirmação indisponível' }, false, 503);
  await save;
  page.reply(staleRead, []);
  await flush();
  assert.match(page.element('jobs').innerHTML, /class="btn ghost save-job"[^>]* disabled/);
  assert.match(page.element('saved-jobs-status').textContent, /confirmação/i);
  const count = page.requests.length;
  await page.element('jobs').buttons['.save-job'][0].handlers.click();
  assert.equal(page.requests.length, count);
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [job]);
  await flush();
  assert.match(page.element('jobs').innerHTML, /Remover dos salvos/);
  assert.doesNotMatch(page.element('jobs').innerHTML, /class="btn ghost save-job"[^>]* disabled/);
});

test('navegação paginada preserva filtros e usa metadados da resposta', async () => {
  const page = createPage();
  const jobs = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, title: 'Vaga fictícia ' + (i + 1) }));
  const metadata = offset => ({ 'x-total-count': '51', 'x-page-limit': '50', 'x-page-offset': String(offset) });
  page.reply(0, jobs.slice(0, 50), true, 200, metadata(0));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 1–50 de 51 vagas.');
  assert.equal(page.element('jobs-prev').disabled, true);
  assert.equal(page.element('jobs-next').disabled, false);
  page.element('job-search-text').value = 'fictícia';
  page.element('job-filter-form').handlers.submit({ preventDefault() {} });
  page.reply(1, jobs.slice(0, 50), true, 200, metadata(0));
  await flush();
  page.element('jobs-next').handlers.click();
  const query = new URL(page.requests[2].url, 'http://localhost').searchParams;
  assert.equal(query.get('q'), 'fictícia');
  assert.equal(query.get('offset'), '50');
  assert.equal(page.element('jobs-next').disabled, true);
  page.reply(2, [jobs[50]], true, 200, metadata(50));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 51–51 de 51 vagas.');
  assert.match(page.element('jobs').innerHTML, /Vaga fictícia 51/);
  assert.equal(page.element('jobs-next').disabled, true);
  assert.equal(page.element('jobs-prev').disabled, false);
  assert.equal(page.element('jobs-page-status').focused, true);
  page.element('jobs-prev').handlers.click();
  assert.equal(new URL(page.requests[3].url, 'http://localhost').searchParams.get('offset'), null);
  page.reply(3, jobs.slice(0, 50), true, 200, metadata(0));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 1–50 de 51 vagas.');
});

test('paginações com falha preservam deslocamento e não aceitam metadados incoerentes', async () => {
  const page = createPage();
  const jobs = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, title: 'Vaga fictícia ' + (i + 1) }));
  const metadata = offset => ({ 'x-total-count': '51', 'x-page-limit': '50', 'x-page-offset': String(offset) });
  page.reply(0, jobs.slice(0, 50), true, 200, metadata(0));
  await flush();
  page.element('jobs-next').handlers.click();
  const second = page.requests[1].url;
  page.reply(1, { message: 'Falha fictícia' }, false, 503);
  await flush();
  assert.equal(page.element('jobs-pager').classList.contains('hidden'), true);
  assert.equal(page.element('jobs-next').disabled, true);
  assert.equal(page.element('jobs').attributes['aria-busy'], 'false');
  page.element('retry-jobs').handlers.click();
  assert.equal(page.requests[2].url, second);
  page.reply(2, [jobs[50]], true, 200, metadata(0)); // old/wrong offset
  await flush();
  assert.match(page.element('jobs').innerHTML, /Resposta de paginação inválida/);
  page.element('retry-jobs').handlers.click();
  assert.equal(page.requests[3].url, second);
  page.reply(3, [jobs[50]], true, 200, metadata(50));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 51–51 de 51 vagas.');
  page.element('refresh-jobs').handlers.click();
  assert.equal(page.requests[4].url, second);
  page.reply(4, [], true, 200, { ...metadata(50), 'x-total-count': '49' });
  await flush();
  assert.equal(page.requests[5].url, '/api/jobs');
  page.reply(5, jobs.slice(0, 49));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 1–49 de 49 vagas.');
});

test('nova busca invalida página pendente e volta ao primeiro resultado', async () => {
  const page = createPage();
  const jobs = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, title: 'Vaga fictícia ' + (i + 1) }));
  const metadata = offset => ({ 'x-total-count': '51', 'x-page-limit': '50', 'x-page-offset': String(offset) });
  page.reply(0, jobs.slice(0, 50), true, 200, metadata(0));
  await flush();
  page.element('jobs-next').handlers.click();
  page.element('job-search-text').value = 'nova busca';
  page.element('job-filter-form').handlers.submit({ preventDefault() {} });
  const search = new URL(page.requests[2].url, 'http://localhost');
  assert.equal(search.searchParams.get('offset'), null);
  assert.equal(search.searchParams.get('q'), 'nova busca');
  page.reply(2, [{ id: 99, title: 'Resultado da nova busca' }]);
  await flush();
  page.reply(1, [jobs[50]], true, 200, metadata(50));
  await flush();
  assert.equal(page.element('jobs-page-status').textContent, 'Mostrando 1–1 de 1 vaga.');
  assert.match(page.element('jobs').innerHTML, /Resultado da nova busca/);
  assert.doesNotMatch(page.element('jobs').innerHTML, /Vaga fictícia 51/);
  assert.equal(page.element('jobs-pager').classList.contains('hidden'), true);
});

test('exportação rejeita página com cursor repetido sem iniciar nova consulta', async () => {
  const page = createPage();
  await loginCandidate(page, { id: 3, title: 'Vaga fictícia' });
  const pending = page.element('export-profile').handlers.click();
  const count = page.requests.length;
  page.reply(count - 1, { profile: { name: 'Exemplo', email: 'ana@example.com' },
    applications: [], savedJobs: [], nextOffset: 0 });
  await flush();
  // Resolve unintended requests on the old implementation so RED cannot hang.
  if (page.requests.length > count) page.reply(count, { message: 'Cursor repetido' }, false);
  await pending;
  assert.equal(page.requests.length, count);
  assert.equal(page.element('export-profile').disabled, false);
  assert.match(page.element('profile-status').textContent, /Resposta de exportação inválida/);
});

test('exportação não baixa páginas com dados incompatíveis com a sessão ou coleções inválidas', async () => {
  for (const malformed of [
    { profile: { name: 'Outra pessoa', email: 'other@example.test' } },
    { applications: {} },
    { savedJobs: Array.from({ length: 101 }, () => ({})) },
    { nextOffset: 200 },
    { nextOffset: 100 } // A página não está cheia; o cursor pularia dados.
  ]) {
    const page = createPage();
    await loginCandidate(page, { id: 3, title: 'Vaga fictícia' });
    const pending = page.element('export-profile').handlers.click();
    const count = page.requests.length;
    page.reply(count - 1, { profile: { name: 'Ana', email: 'ana@example.com' },
      applications: [], savedJobs: [], nextOffset: null, ...malformed });
    await pending;
    assert.equal(page.requests.length, count);
    assert.equal(page.element('export-profile').disabled, false);
    assert.match(page.element('profile-status').textContent, /Resposta de exportação inválida/);
  }
});

test('busca privada nas vagas salvas ignora acentos e não envia consultas à API', async () => {
  const a = { id: 3, title: 'Engenharia de Software', company: 'Exemplo', location: 'São Paulo', type: 'fulltime' };
  const b = { id: 4, title: 'Dev Web', company: 'Equipe fictícia', location: 'Natal', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, a);
  assert.match(html, /<label for="saved-job-search">/);
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [a, b]);
  await flush();
  const count = page.requests.length;
  const input = page.element('saved-job-search');
  input.value = '  SAO paulo ';
  input.handlers.input();
  assert.match(page.element('saved-jobs').innerHTML, /Engenharia de Software/);
  assert.doesNotMatch(page.element('saved-jobs').innerHTML, /Dev Web/);
  assert.match(page.element('saved-job-count').textContent, /1 de 2/);
  assert.equal(page.requests.length, count);
  assert.doesNotMatch(page.element('jobs').innerHTML, /Dev Web/);
  input.value = 'sem resultado';
  input.handlers.input();
  assert.match(page.element('saved-jobs').innerHTML, /Nenhuma vaga salva corresponde/);
  assert.match(page.element('saved-job-count').textContent, /0 de 2/);
  page.element('clear-saved-job-search').handlers.click();
  assert.equal(input.value, '');
  assert.match(page.element('saved-jobs').innerHTML, /Dev Web/);
  assert.match(page.element('saved-job-count').textContent, /2 de 2/);
  input.value = 'Natal';
  input.handlers.input();
  page.element('logout').handlers.click();
  assert.equal(input.value, '');
  assert.equal(page.element('saved-job-count').textContent, '');
  assert.equal(input.disabled, true);
});

test('busca das vagas salvas respeita atualização e recuperação de falha', async () => {
  const job = { id: 3, title: 'Dev Java', company: 'Exemplo', location: 'Remoto', type: 'fulltime' };
  const page = createPage();
  await loginCandidate(page, job);
  const input = page.element('saved-job-search');
  input.value = 'Java';
  input.handlers.input();
  page.element('nav-saved-jobs').handlers.click();
  assert.equal(input.disabled, true);
  assert.equal(page.element('saved-job-count').textContent, '');
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), { message: 'Erro fictício' }, false, 503);
  await flush();
  assert.equal(input.disabled, true);
  assert.equal(page.element('saved-job-count').textContent, '');
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [job]);
  await flush();
  assert.equal(input.disabled, false);
  assert.match(page.element('saved-jobs').innerHTML, /Dev Java/);
  assert.match(page.element('saved-job-count').textContent, /1 de 1/);
});

test('tipo de contrato combina com busca privada, não altera favoritos e é limpo na saída', async () => {
  const a = { id: 11, title: 'Dev Web', company: 'Equipe', location: 'Natal', type: 'fulltime' };
  const b = { id: 12, title: 'Dev Web estágio', company: 'Equipe', location: 'Natal', type: 'internship' };
  const c = { id: 13, title: 'Dev Java estágio', company: 'Equipe', location: 'Natal', type: 'internship' };
  const page = createPage();
  await loginCandidate(page, a);
  assert.match(html, /<label for="saved-job-type">/);
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [a,b,c]);
  await flush();
  const count = page.requests.length;
  const type = page.element('saved-job-type');
  type.value = 'internship';
  type.handlers.change();
  assert.match(page.element('saved-job-count').textContent, /2 de 3/);
  assert.doesNotMatch(page.element('saved-jobs').innerHTML, /data-job-id="11"/);
  const input = page.element('saved-job-search');
  input.value = 'web';
  input.handlers.input();
  assert.match(page.element('saved-job-count').textContent, /1 de 3/);
  assert.match(page.element('saved-jobs').innerHTML, /data-job-id="12"/);
  assert.doesNotMatch(page.element('saved-jobs').innerHTML, /data-job-id="13"/);
  page.element('clear-saved-job-search').handlers.click();
  assert.equal(type.value, '');
  assert.match(page.element('saved-job-count').textContent, /3 de 3/);
  type.value = 'contract';
  type.handlers.change();
  assert.match(page.element('saved-job-count').textContent, /0 de 3/);
  assert.equal(page.requests.length, count);
  page.element('nav-saved-jobs').handlers.click();
  assert.equal(type.disabled,true);
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), {message:'falha fictícia'},false,503);
  await flush();
  assert.equal(type.disabled,true);
  page.element('nav-saved-jobs').handlers.click();
  page.reply(page.requests.findLastIndex(r => r.url === '/api/saved-jobs'), [a,b,c]);
  await flush();
  assert.equal(type.disabled,false);
  assert.match(page.element('saved-job-count').textContent, /0 de 3/);
  page.element('logout').handlers.click();
  assert.equal(type.value,'');
  assert.equal(type.disabled,true);
});
