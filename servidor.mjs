/**
 * Servidor do INTERLUDE: entrega o jogo e apresenta os amigos uns aos outros. node servidor.mjs
 * Nada vai para o disco e não existe conta: as salas moram na memória e somem quando esvaziam.
 * Os carros andam direto de um computador para o outro (WebRTC); quando isso não abre, o servidor faz a ponte.
 */
import http from 'node:http';
import zlib from 'node:zlib';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const POR_SALA = 8, SALAS_MAX = 400, LIGACOES_MAX = 800, POR_CASA = 40, TEXTO_MAX = 64 * 1024, ESTADO_MAX = 96;
const VOLTA_MS = 40000, GRADE_MS = 30000, FIM_MS = 120000, CONTAGEM_MS = 3800;
const CONSOANTES = 'BCDFGJLMNPRSTVXZ', VOGAIS = 'AEU';               // sem O, 0, I e 1: dá para ditar pelo telefone
const FEIOS = /CU|PUT|BUC|FUD|CAG|RAB|PAU|PEN|SEX|NAZ|MER|BUN|XAX|TET|FED/;
const agora = () => performance.now();
const cortar = (v, n) => String(v ?? '').normalize('NFKC').replace(/[\p{C}<>&"'`]/gu, '').replace(/\s+/g, ' ').trim().slice(0, n);
const numero = (v, a, b, padrao = 0) => (Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : padrao);

/**
 * O jogo é um HTML único de 50 MB com imagens, sons e carros dentro do código. No computador abre bem; no iPhone esse texto todo
 * ocupava a memória e a página era fechada, principalmente aberta pelo ícone da tela de início. Aqui cada arquivo embutido sai do
 * texto e ganha um endereço próprio, /a/<marca>. A página fica pequena e o navegador guarda cada peça para sempre.
 */
const FINAL = { 'image/webp': '.webp', 'image/png': '.png', 'image/jpeg': '.jpg', 'font/woff2': '.woff2', 'audio/mpeg': '.mp3' };
export function separar(html) {
  const arquivos = new Map(), partes = []; let de = 0, i = 0;
  while ((i = html.indexOf(';base64,', i)) >= 0) {
    const cabeca = /data:([\w.+-]+\/[\w.+-]+)$/.exec(html.slice(Math.max(0, i - 60), i)), ini = i + 8; let fim = ini;
    for (let c; (c = html.charCodeAt(fim)), (c >= 47 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 61; ) fim++;
    i = fim; if (!cabeca || fim - ini < 2000) continue;
    const corpo = Buffer.from(html.slice(ini, fim), 'base64'), tipo = cabeca[1], nome = '/a/' + createHash('sha1').update(corpo).digest('hex').slice(0, 20) + (FINAL[tipo] ?? '.bin');
    arquivos.set(nome, { tipo, corpo }); partes.push(html.slice(de, ini - 8 - cabeca[0].length), nome); de = fim;
  }
  partes.push(html.slice(de)); return { pagina: partes.join(''), arquivos };
}
/** Ícone e jeito de abrir como aplicativo. Só existe no site: aberto do disco, o navegador recusa estes endereços. */
const FICHA = JSON.stringify({ id: '/', name: 'Interlude', short_name: 'Interlude', description: 'Corrida em mundo aberto', lang: 'pt-BR', start_url: '/', scope: '/', display: 'standalone', display_override: ['fullscreen', 'standalone'], orientation: 'landscape', background_color: '#12181b', theme_color: '#12181b',
  icons: [{ src: '/icones/icone-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icones/icone-512.png', sizes: '512x512', type: 'image/png' }, { src: '/icones/icone-mascara-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] });
const NA_PAGINA = '<link rel="manifest" href="/interlude.webmanifest">\n<link rel="apple-touch-icon" sizes="180x180" href="/icones/icone-180.png">\n';
const ICONES = ['icone-32.png', 'icone-180.png', 'icone-192.png', 'icone-512.png', 'icone-mascara-512.png'];

/** Comprime uma vez só, fora do caminho de quem está jogando. */
const comprimir = (dados, fabrica) => new Promise((ok, erro) => { const p = [], z = fabrica(); z.on('data', (c) => p.push(c)); z.on('end', () => ok(Buffer.concat(p))); z.on('error', erro); z.end(dados); });

export async function iniciarServidor({ porta = 8080, casa = '0.0.0.0', arquivo = fileURLToPath(new URL('./interlude.html', import.meta.url)), avisar = console.log, voltaMs = VOLTA_MS } = {}) {
  /* ------------------------------------------------ o jogo */
  let cru = null, pagina = null, marca = ''; const pronto = {}, soltos = new Map();
  try { cru = await readFile(arquivo); const s = separar(cru.toString('utf8')); pagina = Buffer.from(s.pagina.replace('<title>', () => NA_PAGINA + '<title>')); for (const [n, a] of s.arquivos) soltos.set(n, a); marca = createHash('sha1').update(pagina).digest('hex').slice(0, 20); } catch { avisar('Não achei o arquivo do jogo ao lado do servidor.'); }
  for (const n of ICONES) try { soltos.set('/icones/' + n, { tipo: 'image/png', corpo: await readFile(new URL('./icones/' + n, import.meta.url)), dias: 1 }); } catch { /* sem ícone, o jogo abre igual */ }
  soltos.set('/interlude.webmanifest', { tipo: 'application/manifest+json', corpo: Buffer.from(FICHA), dias: 1 });
  const preparo = cru ? (async () => {
    const t0 = agora(), k = zlib.constants;
    pronto.br = await comprimir(pagina, () => zlib.createBrotliCompress({ params: { [k.BROTLI_PARAM_QUALITY]: 5, [k.BROTLI_PARAM_LGWIN]: 22, [k.BROTLI_PARAM_SIZE_HINT]: pagina.length } }));
    pronto.gzip = await comprimir(pagina, () => zlib.createGzip({ level: 6 }));
    const mb = (b) => (b.length / 1048576).toFixed(1); avisar(`Jogo pronto: ${mb(cru)} MB no disco, página de ${mb(pronto.br)} MB na rede e ${soltos.size} arquivos soltos, em ${((agora() - t0) / 1000).toFixed(1)} s`);
  })().catch((e) => avisar('Sem compressão: ' + e.message)) : Promise.resolve();

  const servidor = http.createServer((q, r) => {
    const texto = (codigo, t) => { r.writeHead(codigo, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); r.end(t); };
    if (q.method !== 'GET' && q.method !== 'HEAD') return texto(405, 'Só leitura');
    const caminho = (q.url || '/').split('?')[0];
    if (caminho === '/saude') return texto(200, 'ok');
    if (caminho === '/favicon.ico' && !soltos.has('/icones/icone-32.png')) { r.writeHead(204, { 'Cache-Control': 'max-age=86400' }); return r.end(); }
    const solto = soltos.get(caminho === '/favicon.ico' ? '/icones/icone-32.png' : caminho);
    if (solto) { r.writeHead(200, { 'Content-Type': solto.tipo, 'Content-Length': solto.corpo.length, 'Cache-Control': solto.dias ? `public, max-age=${solto.dias * 86400}` : 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }); return r.end(q.method === 'HEAD' ? undefined : solto.corpo); }
    if (caminho !== '/' && caminho !== '/index.html' && caminho !== '/interlude.html') return texto(404, 'Não tem nada aqui. O jogo está em /');
    if (!cru) return texto(503, 'O arquivo do jogo não está no servidor.');
    if (caminho === '/interlude.html') { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': cru.length, 'Cache-Control': 'no-cache' }); return r.end(q.method === 'HEAD' ? undefined : cru); }   // o arquivo único, para guardar no computador
    const aceita = String(q.headers['accept-encoding'] || ''), jeito = /\bbr\b/.test(aceita) && pronto.br ? 'br' : /\bgzip\b/.test(aceita) && pronto.gzip ? 'gzip' : '', corpo = jeito ? pronto[jeito] : pagina;
    // no-cache = o navegador guarda o jogo e só pergunta se mudou; sem mudança a resposta é um 304 de poucos bytes.
    const cabeca = { ETag: `"${marca}${jeito && '-' + jeito}"`, 'Cache-Control': 'public, no-cache', Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (String(q.headers['if-none-match'] || '').includes(marca)) { r.writeHead(304, cabeca); return r.end(); }
    if (jeito) cabeca['Content-Encoding'] = jeito;
    r.writeHead(200, { ...cabeca, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': corpo.length }); r.end(q.method === 'HEAD' ? undefined : corpo);
  });
  servidor.keepAliveTimeout = 65000; servidor.headersTimeout = 70000;

  /* ------------------------------------------------ as salas */
  const salas = new Map(), casas = new Map(), ws = new WebSocketServer({ server: servidor, path: '/online', maxPayload: TEXTO_MAX, perMessageDeflate: false });
  ws.on('error', () => {});
  const mandar = (j, m) => { if (j.ws?.readyState === 1) j.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };
  const paraTodos = (s, m, menos) => { const t = JSON.stringify(m); for (const j of s.jogadores.values()) if (j !== menos) mandar(j, t); };
  const verJogador = (j) => ({ lugar: j.lugar, nome: j.nome, quem: j.quem, carro: j.carro, cor: j.cor, acabamento: j.acabamento, rodas: j.rodas, pecas: j.pecas, pronto: j.pronto, caiu: !j.ws, correndo: j.correndo });
  const contar = (s) => paraTodos(s, { t: 'sala', codigo: s.codigo, dono: s.dono, fase: s.fase, jogadores: [...s.jogadores.values()].map(verJogador) });

  function novoCodigo() {
    for (let n = 0; n < 200; n++) { let c = ''; for (let i = 0; i < 5; i++) { const l = i % 2 ? VOGAIS : CONSOANTES; c += l[randomInt(l.length)]; } if (!salas.has(c) && !FEIOS.test(c)) return c; }
    return null;
  }
  function vestir(j, m) { j.carro = cortar(m.carro, 40) || j.carro || ''; j.cor = /^#[0-9a-f]{6}$/i.test(m.cor) ? m.cor : j.cor ?? ''; j.acabamento = cortar(m.acabamento, 20); j.rodas = numero(m.rodas, 0, 50) | 0; j.pecas = /^([aftsvn]\d){0,6}$/.test(m.pecas ?? '') ? m.pecas ?? '' : ''; }
  const quemE = (id) => createHash('sha1').update('casa' + cortar(id, 64)).digest('hex').slice(0, 10);
  function sentar(s, ligacao, m) {
    let lugar = 0; while (s.jogadores.has(lugar)) lugar++;
    const j = { lugar, sala: s, ws: ligacao, nome: cortar(m.nome, 16) || `Piloto ${lugar + 1}`, quem: quemE(m.id), chave: randomBytes(12).toString('hex'), pronto: false, correndo: false, naGrade: false, tempo: 0, ping: 0, relogio: null };
    // dois com o mesmo nome confundem na classificação
    const nomes = new Set([...s.jogadores.values()].map((x) => x.nome.toLowerCase())); for (let n = 2; nomes.has(j.nome.toLowerCase()); n++) j.nome = `${j.nome.replace(/ \d+$/, '').slice(0, 13)} ${n}`;
    vestir(j, m); s.jogadores.set(lugar, j); ligacao.jogador = j; receberNaSala(j); return j;
  }
  function receberNaSala(j) { const s = j.sala; mandar(j, { t: 'bemvindo', lugar: j.lugar, chave: j.chave, codigo: s.codigo, agora: agora() }); if (s.prova) mandar(j, { t: 'prova', prova: s.prova }); contar(s); }
  function tirar(j) {
    const s = j.sala; clearTimeout(j.relogio); if (s.jogadores.get(j.lugar) !== j) return; s.jogadores.delete(j.lugar); if (j.ws) j.ws.jogador = null;
    if (!s.jogadores.size) { clearTimeout(s.relogio); salas.delete(s.codigo); return; }
    if (s.dono === j.lugar) s.dono = ([...s.jogadores.values()].find((x) => x.ws) ?? [...s.jogadores.values()][0]).lugar;
    paraTodos(s, { t: 'saiu', lugar: j.lugar, nome: j.nome }); contar(s); conferirGrade(s); conferirFim(s); conferirProntos(s);
  }

  /* ------------------------------------------------ a corrida */
  function conferirProntos(s) {
    const l = [...s.jogadores.values()].filter((j) => j.ws); if (s.fase !== 'sala' || !s.prova || l.length < 2 || !l.every((j) => j.pronto)) return;
    s.fase = 'grade'; s.corrida = (s.corrida + 1) & 255; const grade = l.map((j) => j.lugar); for (let i = grade.length - 1; i > 0; i--) { const k = randomInt(i + 1); [grade[i], grade[k]] = [grade[k], grade[i]]; }
    for (const j of l) { j.correndo = true; j.naGrade = false; j.tempo = 0; }
    paraTodos(s, { t: 'preparar', grade, corrida: s.corrida }); contar(s); clearTimeout(s.relogio); s.relogio = setTimeout(() => largar(s), GRADE_MS);
  }
  function conferirGrade(s) { if (s.fase === 'grade' && [...s.jogadores.values()].every((j) => !j.correndo || !j.ws || j.naGrade)) largar(s); }
  function largar(s) { if (s.fase !== 'grade') return; clearTimeout(s.relogio); s.fase = 'corrida'; s.em = agora() + CONTAGEM_MS; paraTodos(s, { t: 'largada', em: s.em, corrida: s.corrida }); contar(s); }
  function conferirFim(s) {
    if (s.fase !== 'corrida' && s.fase !== 'grade') return; const l = [...s.jogadores.values()].filter((j) => j.correndo);
    if (l.length && l.some((j) => !j.tempo)) { if (s.fase === 'corrida' && !s.acaba && l.some((j) => j.tempo)) { s.acaba = true; clearTimeout(s.relogio); s.relogio = setTimeout(() => encerrar(s), FIM_MS); } return; }
    encerrar(s);
  }
  function encerrar(s) { clearTimeout(s.relogio); s.acaba = false; s.fase = 'sala'; for (const j of s.jogadores.values()) { j.pronto = false; j.correndo = false; } paraTodos(s, { t: 'fim', corrida: s.corrida }); contar(s); }

  const lerProva = (p) => (p && typeof p === 'object' && typeof p.rota === 'string' && p.rota.length < 50000 && /^[A-Za-z0-9+/=]+$/.test(p.rota) && ['travessia', 'anel', 'poeira'].includes(p.tipo) ? {
    tipo: p.tipo, nome: cortar(p.nome, 48), x: numero(p.x, -1e7, 1e7), z: numero(p.z, -1e7, 1e7), voltas: numero(p.voltas, 1, 9, 1) | 0, comprimento: numero(p.comprimento, 100, 60000, 1000), duracao: numero(p.duracao, 20, 900, 120), rota: p.rota, hora: numero(p.hora, 0, 24, 12),
    clima: { chuva: numero(p.clima?.chuva, 0, 1), nuvens: numero(p.clima?.nuvens, 0, 1), neblina: numero(p.clima?.neblina, 0, 1), molhado: numero(p.clima?.molhado, 0, 1) } } : null);

  /* ------------------------------------------------ mensagens */
  function tratar(l, m) {
    const j = l.jogador, erro = (motivo) => l.send(JSON.stringify({ t: 'erro', motivo }));
    if (m.t === 'ping') { if (j) j.ping = numero(m.r, 0, 5000) | 0; l.send(JSON.stringify({ t: 'pong', a: Number(m.a) || 0, s: agora() })); return; }
    if (!j) {
      if (m.t === 'criar') { if (salas.size >= SALAS_MAX) return erro('lotado'); const codigo = novoCodigo(); if (!codigo) return erro('lotado'); const s = { codigo, versao: cortar(m.versao, 40), dono: 0, fase: 'sala', prova: null, corrida: 0, em: 0, acaba: false, relogio: null, nProva: 0, jogadores: new Map() }; salas.set(codigo, s); sentar(s, l, m); return; }
      if (m.t === 'entrar') {
        const s = salas.get(cortar(m.codigo, 5).toUpperCase()); if (!s) { if (++l.erradas > 12) return l.close(1008, 'codigos'); return erro('codigo'); }
        if (s.versao !== cortar(m.versao, 40)) return erro('versao');
        // Recarregou a página: a cadeira antiga, sem ninguém, é dele. Entra de novo sem ocupar duas e sem perder o comando da sala.
        const quem = quemE(m.id), velha = [...s.jogadores.values()].find((x) => !x.ws && x.quem === quem), eraDono = velha && s.dono === velha.lugar; if (!velha && s.jogadores.size >= POR_SALA) return erro('cheia');
        if (velha) { clearTimeout(velha.relogio); s.jogadores.delete(velha.lugar); if (velha.correndo) paraTodos(s, { t: 'desistiu', lugar: velha.lugar }); }
        const j = sentar(s, l, m); if (velha) { if (eraDono) s.dono = j.lugar; contar(s); conferirGrade(s); conferirFim(s); } return;
      }
      if (m.t === 'voltar') { // a internet piscou: a cadeira ficou guardada
        const s = salas.get(cortar(m.codigo, 5)), v = s && [...s.jogadores.values()].find((x) => x.chave === m.chave); if (!v) return erro('codigo');
        clearTimeout(v.relogio); if (v.ws && v.ws !== l) { v.ws.jogador = null; v.ws.close(4000, 'outra'); } v.ws = l; l.jogador = v; receberNaSala(v); if (s.fase === 'corrida') mandar(v, { t: 'largada', em: s.em, corrida: s.corrida }); return;
      }
      return erro('fora');
    }
    const s = j.sala;
    switch (m.t) {
      case 'sinal': { const v = s.jogadores.get(m.para); if (v && v !== j && m.d) mandar(v, { t: 'sinal', de: j.lugar, d: m.d }); return; }
      case 'carro': vestir(j, m); contar(s); return;
      case 'pronto': if (s.fase !== 'sala' || (m.v && (!s.prova || m.n !== s.prova.n))) return; j.pronto = !!m.v; contar(s); conferirProntos(s); return;
      case 'prova': { if (j.lugar !== s.dono || s.fase !== 'sala') return; const p = lerProva(m.prova); if (!p) return erro('prova'); p.n = ++s.nProva; s.prova = p; for (const x of s.jogadores.values()) x.pronto = false; paraTodos(s, { t: 'prova', prova: p }); contar(s); return; }
      case 'na-grade': j.naGrade = true; conferirGrade(s); return;
      case 'chegou': { if (s.fase !== 'corrida' || !j.correndo || j.tempo) return; j.tempo = numero(m.tempo, 1, agora() - s.em + 3000, agora() - s.em); paraTodos(s, { t: 'chegada', lugar: j.lugar, tempo: j.tempo, corrida: s.corrida }); conferirFim(s); return; }
      case 'desistiu': if (j.correndo) { j.correndo = false; paraTodos(s, { t: 'desistiu', lugar: j.lugar }); contar(s); conferirGrade(s); conferirFim(s); } return;
      case 'sair': tirar(j); return;
      default:
    }
  }

  ws.on('connection', (l, q) => {
    const casaDe = String(q.headers['x-forwarded-for'] || q.socket.remoteAddress || '').split(',')[0].trim(), n = casas.get(casaDe) ?? 0;
    if (ws.clients.size > LIGACOES_MAX || n >= POR_CASA) { l.close(1013, 'cheio'); return; } casas.set(casaDe, n + 1);
    Object.assign(l, { jogador: null, erradas: 0, visto: agora(), textos: 220, estados: 260, enchido: agora(), demais: 0 });
    l.on('pong', () => { l.visto = agora(); }); l.on('error', () => {});
    l.on('message', (dados, binario) => {
      const t = agora(), p = (t - l.enchido) / 1000; l.enchido = t; l.visto = t; l.textos = Math.min(220, l.textos + p * 40); l.estados = Math.min(260, l.estados + p * 130);
      if (binario ? --l.estados < 0 : --l.textos < 0) { if (++l.demais > 600) l.close(1008, 'demais'); return; }
      if (binario) { // ponte: o segundo byte chega dizendo para quem é e sai dizendo de quem veio
        const j = l.jogador; if (!j || dados.length < 8 || dados.length > ESTADO_MAX || dados[0] !== 1) return; const quais = dados[1]; dados[1] = j.lugar;
        for (const v of j.sala.jogadores.values()) if (v !== j && quais & (1 << v.lugar) && v.ws?.readyState === 1 && v.ws.bufferedAmount < 6000) v.ws.send(dados, { binary: true }); return;
      }
      let m; try { m = JSON.parse(dados.toString()); } catch { return; } if (m && typeof m === 'object' && typeof m.t === 'string') try { tratar(l, m); } catch (e) { avisar('mensagem estranha: ' + e.message); }
    });
    l.on('close', () => {
      const c = (casas.get(casaDe) ?? 1) - 1; if (c > 0) casas.set(casaDe, c); else casas.delete(casaDe);
      const j = l.jogador; if (!j || j.ws !== l) return; j.ws = null; j.pronto = false; contar(j.sala); clearTimeout(j.relogio); j.relogio = setTimeout(() => tirar(j), voltaMs); conferirGrade(j.sala);
    });
  });
  const batida = setInterval(() => { const t = agora(); for (const l of ws.clients) { if (t - l.visto > 25000) l.terminate(); else if (l.readyState === 1) l.ping(); } }, 8000);
  const pings = setInterval(() => { for (const s of salas.values()) if (s.jogadores.size > 1) paraTodos(s, { t: 'pings', p: Object.fromEntries([...s.jogadores.values()].map((j) => [j.lugar, j.ping])) }); }, 2000);

  await new Promise((ok, erro) => { servidor.once('error', erro); servidor.listen(porta, casa, ok); });
  avisar(`No ar na porta ${servidor.address().port}`);
  return { porta: servidor.address().port, salas, preparo, async fechar() { clearInterval(batida); clearInterval(pings); for (const s of salas.values()) { clearTimeout(s.relogio); for (const j of s.jogadores.values()) clearTimeout(j.relogio); } for (const l of ws.clients) l.terminate(); servidor.closeAllConnections?.(); await new Promise((ok) => servidor.close(ok)); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await iniciarServidor({ porta: Number(process.env.PORT) || 8080 }); const sair = () => { s.fechar().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }; process.on('SIGTERM', sair); process.on('SIGINT', sair);
}
