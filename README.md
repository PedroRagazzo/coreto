# Coreto

[![CI](https://github.com/PedroRagazzo/coreto/actions/workflows/ci.yml/badge.svg)](https://github.com/PedroRagazzo/coreto/actions/workflows/ci.yml)

Plataforma aberta de comunidades com chat em tempo real e salas de voz.
Front-end em React + TypeScript + Tailwind CSS; tempo real em Node.js + socket.io; voz por WebRTC.

> [!WARNING]
> **Protótipo: não use em produção.** O login é só nome + PIN de 4 dígitos, todo espaço é
> público, e a voz não foi validada com muitas pessoas ou fora da rede local.
> Veja [Limitações do protótipo](#limitações-do-protótipo).

## Rodando

Requer Node.js 22.12+ e PostgreSQL.

1. Copie `server/.env.example` para `server/.env` e ajuste a `DATABASE_URL` (usuário, senha, porta).
2. Instale as dependências e crie as tabelas:

   ```bash
   npm install
   npm run db:migrate -w server
   ```

   O `db:migrate` cria o banco se ele ainda não existir e aplica as migrations de `server/prisma/migrations`.
3. Rode:

   ```bash
   npm run dev
   ```

Na primeira execução com o banco vazio, o servidor cria os espaços e canais de demonstração.

- Front-end: http://localhost:5173
- Servidor em tempo real: http://localhost:3001 (`/health` responde `{"ok":true}`)

Abra duas janelas (uma anônima) com nomes diferentes para ver mensagens, digitação, presença e voz entre usuários.

| Variável | Onde | Padrão |
|---|---|---|
| `DATABASE_URL` | server (`server/.env`) | obrigatória: conexão PostgreSQL |
| `TEST_DATABASE_URL` | server (`server/.env`) | banco dos testes de integração; nome terminado em `_test` |
| `SERVER_PORT` | server | `3001` |
| `CLIENT_ORIGIN` | server | `http://localhost:5173,http://127.0.0.1:5173` |
| `ICE_SERVERS` | server | STUN público do Google (JSON de `RTCIceServer[]`) |
| `UPLOAD_DIR` | server | `uploads` (pasta dos anexos: imagens e arquivos) |
| `UPLOAD_QUOTA_MB` | server | `10240` (10 GB): espaço máximo de todos os anexos juntos; passando disso, o envio é recusado |
| `SUPER_ADMIN_NAMES` | server | vazio. Nomes de contas (separados por vírgula) que são **administradoras gerais**: têm todas as permissões em todos os espaços e podem excluir espaços, canais de texto e de voz mesmo sem ser donas. A conta precisa já existir: quem criar o nome primeiro vira administrador |
| `CLIENT_DIST` | server | `../client/dist`: se existir, o servidor também entrega o site |
| `VITE_SERVER_URL` | client | em dev, `http://localhost:3001`; no build, a mesma origem do site |

## Publicar (Docker e Dokploy)

Em produção, um container só entrega o site, a API e o socket.io no mesmo endereço. O `Dockerfile` da raiz gera
a imagem; ao iniciar, ela aplica as migrations (`prisma migrate deploy`) e sobe o servidor na porta 3000. O CI
constrói a imagem e sobe o container contra um PostgreSQL vazio a cada push.

```bash
docker build -t coreto .
docker run -p 3000:3000 -e DATABASE_URL=postgresql://... -v coreto-uploads:/data/uploads coreto
```

No [Dokploy](https://dokploy.com):

1. **Banco:** crie um PostgreSQL no projeto e copie a "Internal Connection URL".
2. **App:** crie uma Application com o provedor Git apontando para este repositório (branch `main`) e build
   type **Dockerfile**.
3. **Variáveis:** `DATABASE_URL` (a URL interna do banco). Para TURN, veja [TURN](#turn).
4. **Volume:** monte um volume em `/data/uploads`, senão os anexos (imagens e arquivos) somem a cada deploy.
5. **Domínio:** porta 3000, com HTTPS (Let's Encrypt). Sem domínio próprio, use `coreto.<IP-da-VPS>.nip.io`
   (o Dokploy não ativa HTTPS para sslip.io). **Microfone, câmera e tela só funcionam em HTTPS.**
6. **Deploy.** O primeiro deploy cria as tabelas e os espaços de demonstração.
7. **Deploy automático:** com o Autodeploy ligado, copie a "Webhook URL" da aba Deployments e cadastre-a no
   GitHub (Settings → Webhooks, `application/json`, só o evento push). Cada push na `main` faz um deploy novo.

### TURN no Dokploy

`deploy/coturn/docker-compose.yml` sobe um coturn para as chamadas. No Dokploy, crie um serviço **Compose**
(tipo "Docker Compose", não Stack) apontando para esse arquivo, com `TURN_EXTERNAL_IP` = IP público da VPS.
O compose gera o segredo do TURN na primeira vez num volume com nome fixo, `coreto-turn-secret`. No app, monte
esse volume em `/turn` e defina:

```
TURN_URLS=turn:<IP>:3490?transport=udp,turn:<IP>:3490?transport=tcp
TURN_SECRET_FILE=/turn/turn-secret
```

Assim ninguém precisa copiar o segredo. A VPS precisa aceitar a porta 3490 (UDP e TCP) e a faixa 40000–40199
(UDP). Para conferir de fora, sem o segredo: `node deploy/coturn/check.mjs <IP> 3490` (STUN por UDP e TCP, e
TURN exigindo autenticação). O coturn recusa retransmitir para endereços internos (10.x, 172.16–31.x, 192.168.x,
127.x), para ninguém usar o TURN para alcançar a rede interna da VPS.

**TURN da Cloudflare (opcional).** Se o servidor fica longe de quem conversa (um servidor na Europa para pessoas no
Brasil), quem cai na retransmissão fala com atraso alto. No painel da Cloudflare, em **Realtime → TURN**, crie uma chave
e defina no app:

```
CLOUDFLARE_TURN_KEY_ID=<id da chave>
CLOUDFLARE_TURN_API_TOKEN=<token da chave>
```

A retransmissão passa a ser a da Cloudflare, no datacenter mais perto de cada pessoa, e o coturn fica como reserva: usado
quando ela não entrega a credencial, e pela conexão que não se firma com ela em 15 segundos ou volta a falhar. Vale para a voz, a câmera e o que mais for retransmitido. A voz segue cifrada de
ponta a ponta entre os navegadores. A cobrança é por tráfego, com uma franquia mensal: confira os preços e o seu consumo
no painel. Quando funciona, o log do servidor mostra `[turn] retransmissão pela Cloudflare ligada.`

### Servidor de mídia (SFU) para transmissões de tela

Na malha P2P, quem transmite a tela envia uma cópia do vídeo para cada espectador; com 3 ou mais, o upload se
divide e a imagem perde nitidez. Com um servidor de mídia ([LiveKit](https://livekit.io)), quem transmite envia
**uma cópia só** e o servidor a reparte. Só a tela passa por ele: a voz e a câmera continuam P2P. Sem o servidor
de mídia (ou se ele cair), a tela segue pela malha como antes, sem ninguém precisar fazer nada.

1. No Dokploy, crie um serviço **Compose** (tipo "Docker Compose", não Stack) apontando para
   `deploy/livekit/docker-compose.yml`, com `LIVEKIT_NODE_IP` = IP público da VPS.
2. Na aba **Domains** desse serviço, crie um domínio HTTPS para o serviço `livekit`, porta **7880** (sem domínio
   próprio, `livekit.<IP-da-VPS>.nip.io`).
3. Libere na VPS a porta **7881 (TCP)** e a **7882 (UDP)**, por onde o vídeo passa.
4. No app do Coreto, monte o volume `coreto-livekit-secret` em `/livekit` (o compose cria o segredo nele na primeira
   subida, como no TURN) e defina:

   ```
   LIVEKIT_URL=wss://livekit.<IP-da-VPS>.nip.io
   LIVEKIT_SECRET_FILE=/livekit/livekit-secret
   ```

   Faça o deploy do app de novo. Quem entrar numa chamada a partir daí transmite pelo servidor de mídia.
5. Para conferir de fora, sem o segredo: `node deploy/livekit/check.mjs livekit.<IP>.nip.io <IP>` (domínio HTTPS e porta
   TCP 7881). A porta UDP 7882 só se confere com uma transmissão de verdade: no palco, o painel de estatísticas
   mostra "servidor de mídia" quando a imagem está passando por ele e "direto (P2P)" quando não.

A tela sai em mais de um tamanho (simulcast) e o servidor entrega a cada um o que a internet aguenta. Quem assiste
também pode escolher **Qualidade: Leve** (metade do tamanho) na barra de baixo do vídeo; a escolha vale para todas as
transmissões e fica guardada no aparelho. O painel de estatísticas diz se a imagem chega por **UDP** ou **TCP** (o TCP
trava mais quando a internet falha) e se passa pela retransmissão.

O servidor do Coreto só assina os tokens de acesso (JWT) com o segredo; quem pode transmitir (permissão STREAM)
recebe um token que envia vídeo, e os outros, um que só recebe. A sala do LiveKit é a sala de voz. Quem está atrás
de NAT restrito chega ao servidor de mídia pelo TURN do Coreto. Variáveis: `LIVEKIT_URL`, `LIVEKIT_API_KEY`
(padrão `coreto`), `LIVEKIT_API_SECRET` ou `LIVEKIT_SECRET_FILE`, `LIVEKIT_TOKEN_TTL_SECONDS`.

### Backup do banco

O servidor faz o backup sozinho: todo dia às 06:00 UTC (03:00 em Brasília) ele grava uma cópia compactada do banco
(`pg_dump` 17, que vem na imagem) em `/data/backups` e guarda as 14 mais recentes. Junto, espelha os anexos pequenos
(até 8 MB: imagens e arquivos) em `/data/backups/uploads`, que o banco não guarda; os maiores ficam de fora, porque copiá-los
dobraria o espaço dos arquivos no disco. Se ele sobe e a última cópia tem mais de um dia (ou não há
nenhuma), faz uma logo depois; um deploy no mesmo dia não gera cópia à toa. Se a cópia falha, o erro aparece nos logs
(`[backup] falha: ...`) e ele tenta de novo em uma hora.

No Dokploy, só falta um volume (por exemplo, `coreto-backups`) montado em `/data/backups`; sem ele as cópias somem a
cada deploy. Não precisa criar agendamento. Para conferir, procure `backup automático ligado` nos logs do app.
Variáveis (todas opcionais): `BACKUP_DIR` (a imagem já define `/data/backups`; sem ela o backup automático fica
desligado, como no desenvolvimento), `BACKUP_KEEP` (14), `BACKUP_HOUR_UTC` (6) e `BACKUP_AUTO=false` para desligar.

`npm run backup -w server` faz uma rodada na hora, no terminal do app. As cópias ficam na própria VPS: protegem contra
erro humano e banco corrompido, não contra perder a VPS; de vez em quando, baixe uma para outro lugar. Para restaurar,
no terminal do app (isto apaga e recria as tabelas a partir da cópia):

```bash
pg_restore --clean --if-exists --no-owner --dbname="${DATABASE_URL%%\?*}" /data/backups/coreto-AAAAMMDD-HHMMSS.dump
cp -n /data/backups/uploads/* /data/uploads/   # só se perdeu também os anexos
```

### Alerta de servidor fora do ar

O aviso precisa vir de fora do servidor (um servidor fora do ar não consegue avisar), então quem confere é o GitHub:
`.github/workflows/monitor.yml` roda de 10 em 10 minutos, pede `GET /health` ao endereço de `desktop/coreto.config.json`
(`deploy/monitor/`, até 4 tentativas com 30 s entre elas, para um deploy não virar alarme) e avisa **uma vez quando cai e
uma vez quando volta**. O estado ("já avisei") fica na execução anterior do próprio workflow (o passo "Registrar queda"
rodou ou não), sem issue pública nem arquivo no repositório, então um servidor fora do ar por horas não gera uma enxurrada.

- **Sem configurar nada:** a execução fica vermelha na primeira queda e o GitHub manda e-mail (e notificação no app do GitHub).
- **Notificação no celular (ntfy):** instale o app gratuito [ntfy](https://ntfy.sh) (sem conta), toque em "+" e assine um tópico
  com um nome comprido e aleatório, por exemplo `coreto-` e mais 20 letras (o nome é a senha: quem o souber lê e escreve nele).
  No GitHub, em Settings → Secrets and variables → Actions → New repository secret, crie `NTFY_TOPIC` com esse nome.
- **Discord (opcional):** num canal, Editar canal → Integrações → Webhooks → Novo webhook, copie a URL e guarde como o segredo
  `DISCORD_WEBHOOK`.
- **Conferir:** em Actions → Monitor → Run workflow, marque "teste": ele só manda um aviso de teste e diz se nenhum segredo está
  configurado. Os segredos ficam só no GitHub; nunca no código.
- **Disco enchendo:** o `/health` também informa quanto do disco da VPS está ocupado (`server/src/disk.ts`, lido da pasta dos
  anexos, que num volume do Docker fica no disco da própria VPS). O monitor avisa **uma vez** quando passa de **80%** (aviso),
  de novo quando passa de **90%** (urgente) e uma vez quando volta ao normal, e a execução fica vermelha na primeira vez (e-mail
  do GitHub). Os avisos dizem quantos GB sobram. As faixas mudam com `DISK_WARN_PERCENT` e `DISK_CRITICAL_PERCENT` no passo
  "Conferir o servidor" do workflow. Quando o disco enche, o jeito mais rápido de liberar espaço é apagar anexos antigos e
  backups velhos (`BACKUP_KEEP`) ou aumentar o disco da VPS. Um servidor de versão anterior, que ainda não informa o disco,
  segue sendo monitorado só quanto a estar no ar.
- O GitHub desliga workflows agendados em repositórios sem nenhuma atividade por 60 dias; um commit reativa. Os horários dos
  agendamentos podem atrasar alguns minutos.

## App de desktop (Windows)

`desktop/` é um app Electron que abre o servidor de `desktop/coreto.config.json`, como o app do Discord abre o
site. O site roda isolado, sem acesso ao Node. O app só acrescenta quatro coisas:

- um seletor de telas e janelas para compartilhar (o Electron não tem um próprio);
- o som do programa compartilhado, como no Discord (veja abaixo);
- permissão de microfone, câmera e tela só para o servidor configurado;
- links de fora abrindo no navegador padrão.

Se o servidor não responder, aparece uma página para tentar de novo.

**Som da janela e da tela (a partir da 0.5.0):** o Chromium só captura o som do sistema inteiro, e isso inclui a própria chamada (quem
assiste ouviria a conversa de volta). O app leva `desktop/native/coreto-audio.cpp`, um helper de ~200 linhas que usa a
captura de áudio por processo do Windows 10 (a mesma que o Discord usa): ao compartilhar uma **janela** só sai o som do
programa dela; ao compartilhar a **tela inteira** sai tudo menos o próprio Coreto. O helper escreve PCM de 16 bits,
estéreo, 48 kHz; o processo principal repassa à página, que o toca numa faixa de áudio
(`client/src/lib/app-audio.ts` e `client/public/app-audio.worklet.js`) e a junta ao vídeo. Sem o helper (ou fora do
Windows) volta ao som do sistema inteiro na tela inteira. `npm run native-helpers` compila este helper e o dos atalhos
(precisa do Visual Studio com as ferramentas de C++; o `npm run dist` já faz isso, e o `windows-latest` do GitHub
Actions já tem).

**Atalhos em jogos (a partir da 0.7.0):** o `globalShortcut` do Electron usa o `RegisterHotKey` do Windows, que não
chega a um jogo em tela cheia, e não aceita uma tecla sozinha. Por isso há um segundo helper,
`native/coreto-keys.exe`, que lê o teclado pelo Raw Input (`RIDEV_INPUTSINK`, sem hook e sem injetar nada em outros
programas) e avisa o app quando uma combinação de atalho é apertada, com qualquer programa em primeiro plano. Não
engole as teclas (o jogo continua recebendo tudo) e dispara quando todas as teclas do atalho estão apertadas, mesmo
com outras seguradas (andar no jogo); havendo dois atalhos satisfeitos, vale o de mais teclas. O site manda a
combinação em códigos de varredura (`toScanSpec`, em `shared/src/keybinds.ts`) e o app confere o formato antes de
repassar ao helper. Sem o helper (desenvolvimento, ou fora do Windows) as combinações com modificador seguem pelo
`globalShortcut`, como antes. Limite do Windows: se o jogo roda **como administrador**, o Coreto também precisa rodar
como administrador para ver as teclas.

**Mouse e "mutar enquanto segura" (a partir da 0.8.0):** o helper também lê os botões do meio e laterais do mouse
(códigos `F003`, `F004` e `F005`), só enquanto algum atalho usa um deles, porque o mouse manda centenas de avisos de
movimento por segundo. E avisa quando o atalho é solto (`release`), o que o site recebe por `onShortcutRelease`; a
existência dessa função é como o site sabe que o app entende o mouse. Num app mais antigo, esses atalhos valem só com o
Coreto em foco, e a tela de atalhos pede para atualizar.

**Botão de baixar no site:** a tela de login e Configurações → App de desktop (no navegador) têm o botão
“Baixar para Windows”. Ele aponta para `/download`, que o servidor redireciona para o instalador da última release
(consulta a API do GitHub e guarda o link por 10 minutos; se o GitHub falhar, cai na página de releases). Não precisa
mexer no site a cada versão nova.

```bash
cd desktop
npm install
npm start -- --url=http://localhost:3001   # abre apontando para outro servidor
npm run dist                               # gera release/Coreto-Setup-<versão>.exe
```

Uma tag `v<versão>` (a mesma de `desktop/package.json`) faz o GitHub Actions gerar o instalador e publicar a
release com ele. O instalador não é assinado, então o Windows mostra um aviso na primeira vez.

**Robustez do app** (acrescentada depois da 0.7.1; chega aos amigos com a próxima release):
- **Janela fora da tela:** a posição guardada (`window.json`) só vale se pelo menos 200×100 px da janela ainda aparecem
  numa tela (`desktop/src/window-bounds.js`, `fitWindowState`). Sem o segundo monitor, a janela abre centralizada; um
  tamanho maior que a tela principal é encolhido; arquivo estragado volta ao padrão. Conferido abrindo o app de verdade
  com uma posição fora da tela e com uma no segundo monitor.
- **Desligar o Windows com o app aberto:** o `before-quit` não dispara no desligamento, então o "fechar só esconde" da
  bandeja impedia a janela de fechar. Agora `session-end` marca a saída e chama `app.quit()`, o que também para os helpers.
  NÃO testado de verdade (exige desligar o Windows); a regra vem da documentação do Electron.
- **Seletor de tela chamado duas vezes** (clique duplo, duas abas): o segundo pedido recebe a escolha do primeiro e o
  seletor aberto vem para a frente, em vez de abrir outro e quebrar o registro dos canais.
- **EPIPE nos helpers:** escrever na entrada de um helper que acabou de morrer não abre mais a janela de erro do Electron.
- **Redirecionamento:** `will-redirect` passa pela mesma regra de `will-navigate`; o site não consegue levar a janela
  (com a ponte do desktop) para outro endereço por um redirecionamento.

**Bandeja do Windows** (a partir da 0.3.0): como o Discord, fechar a janela deixa o Coreto rodando na bandeja,
inclusive no meio de uma chamada. Clicar no ícone traz a janela de volta; o botão direito tem "Abrir o Coreto",
"Procurar atualizações" (ou "Reiniciar e atualizar", quando há versão baixada) e "Sair do Coreto". Na primeira vez
um aviso explica onde o app ficou. Dá para desligar em Configurações → App de desktop → "Minimizar para a bandeja ao
fechar". Aberto junto com o Windows, o app começa direto na bandeja.

**Atualização automática** (a partir da 0.2.0): o app instalado consulta o `latest.yml` da última release do GitHub
ao abrir e a cada 4 horas, com o `electron-updater`. Se houver versão nova, baixa em segundo plano e mostra no topo
"A versão X está pronta — Reiniciar agora". Se a pessoa não reiniciar, a versão nova é instalada ao fechar o app. O
site em si não depende disso: ele se atualiza a cada deploy. Para testar sem publicar, sirva uma pasta `release/`
gerada pelo `npm run dist` e rode o app com `CORETO_UPDATE_TEST=<url da pasta>` e um `desktop/dev-app-update.yml`
(`provider: generic`, `url: <a mesma>`), usando no `package.json` uma versão menor que a da pasta.

## Testes

```bash
npm test
```

- **Unitários** (`server/test/unit`): regras puras (permissões, nomes, texto e menções, enquetes, qualidade da transmissão, backup, monitor, bot de música…). Rodam sempre, sem banco.
- **Integração** (`server/test/integration`): sobem o servidor de verdade numa porta livre e conversam com ele por
  clientes socket.io, cobrindo sessão, presença, mensagens, permissões, conversas diretas, voz, gestão de espaços e
  canais e persistência após reinício. Precisam de `TEST_DATABASE_URL` (em `server/.env` ou no ambiente); sem ela, são
  pulados com um aviso.

Os testes de integração **apagam o banco** a cada arquivo, por isso só aceitam um banco cujo nome termine em `_test`
(por exemplo, `postgresql://postgres:SUA_SENHA@localhost:5432/coreto_test`). As migrations são aplicadas sozinhas.

O CI (`.github/workflows/ci.yml`) roda a cada push e pull request no GitHub Actions, com PostgreSQL 17: checagem de tipos,
todos os testes e o build de produção do client. Um job à parte checa os tipos e roda os testes do app de desktop
(`cd desktop && npm run typecheck && npm test`: testes do Node, sem o binário do Electron).

## Testes do site

Os testes acima não abrem o site. Estes sim: o Playwright sobe o **servidor de verdade** com o **site já compilado**
(`client/dist`) e um banco de teste zerado, abre navegadores de verdade e faz o que uma pessoa faria. Cada pessoa do
teste é uma janela própria, então dá para conferir o que *outra* pessoa vê: a mensagem que chega, a enquete que todos
votam, a voz que chega do outro lado da chamada, a transmissão de tela, o mosaico numa janela em pé.

```bash
npm run e2e
```

- Precisa de `TEST_DATABASE_URL` com um banco cujo nome termine em `_test` (o mesmo cuidado dos testes de integração; use
  outro banco, como `coreto_e2e_test`, para não misturar). O banco é apagado a cada rodada.
- A primeira vez precisa do navegador: `npx playwright install chromium`. Para usar o Edge ou o Chrome que já estão no
  computador, sem baixar nada: `E2E_BROWSER=msedge npm run e2e` (ou `chrome`).
- Para rodar um arquivo só, sem recompilar o site: `npm run test -w e2e -- tests/chat.spec.ts`. Depois de mudar o
  client, rode `npm run build` antes (o `npm run e2e` já faz isso).
- Para conferir também a transmissão pelo servidor de mídia (LiveKit), suba um `livekit-server --dev --node-ip 127.0.0.1`
  local e rode com `E2E_LIVEKIT_URL=ws://localhost:7880`: os testes de transmissão passam a usá-lo e um teste a mais
  (trocar a janela com a transmissão no ar) roda. Sem a variável, e no CI, a tela vai pela malha P2P. Com também
  `E2E_LIVEKIT_BIN=<caminho do livekit-server>`, roda o teste que derruba e religa o servidor de mídia sozinho (~1 min; não
  deixe outro livekit-server na porta 7880).
- Não há microfone, tela nem internet de verdade: o microfone é o falso do Chromium (um tom), a tela transmitida é um
  canvas desenhado (`e2e/support/app.ts`), e a pré-visualização de links responde "nada" (`e2e/start-server.ts`). O
  bot de música está ligado, mas com um tom de 4 s no lugar do YouTube (`server/test/support/fake-music-source.ts`; ele
  precisa do WebRTC nativo, o mesmo dos testes do servidor). A transmissão vai pela malha P2P, como numa instalação sem LiveKit.
- Quando um teste falha, o Playwright guarda uma captura de tela e o trace em `e2e/test-results`
  (`npx playwright show-trace <trace.zip>` mostra passo a passo). No CI, essa pasta sobe como artefato da execução.

O job "Testes do site" do CI roda isso a cada push, ao lado dos testes de integração.

## Estrutura

```
coreto/
├── shared/src/              Contrato único entre servidor e cliente
│   ├── models.ts            Espaço, Categoria, Canal, Cargo, Membro, Mensagem, Anexo, Voz
│   ├── markup.ts            Formatação das mensagens e menções (servidor e cliente usam o mesmo parser)
│   ├── search.ts            Texto normalizado da busca (sem acentos, minúsculo)
│   ├── permissions.ts       Bit flags (ler, escrever, conectar, falar...)
│   └── protocol.ts          Eventos socket.io tipados + formatos de sinalização WebRTC
├── Dockerfile               Imagem de produção: site + API + socket.io num container
├── deploy/coturn/           TURN para o Dokploy (compose) e verificador sem segredo (check.mjs)
├── deploy/livekit/          Servidor de mídia (LiveKit) para as transmissões de tela, e verificador (check.mjs)
├── desktop/                 App de desktop (Electron) e instalador do Windows
├── e2e/                     Testes do site no navegador (Playwright): servidor real, várias pessoas, voz e telas
├── server/
│   ├── prisma/              Esquema (schema.prisma) e migrations do PostgreSQL
│   ├── prisma.config.ts     Configuração do Prisma (lê DATABASE_URL de server/.env)
│   ├── test/                Testes unitários e de integração (Vitest)
│   └── src/
│       ├── index.ts         Processo: banco, dados de demonstração e encerramento
│       ├── app.ts           HTTP (login, anexos) + socket.io + autenticação (startServer)
│       ├── store.ts         Estrutura em memória e quem pode o quê (membros, permissões, espaços, canais)
│       ├── store/           O que se lê e grava no banco, um assunto por arquivo (contas, mensagens, sons...)
│       ├── uploads.ts       POST/GET /uploads, pasta dos arquivos e limpeza
│       ├── images.ts        Reconhece PNG/JPEG/GIF/WebP pelo conteúdo e lê as dimensões
│       ├── turn.ts          Servidores ICE e credenciais TURN temporárias
│       ├── music/           Bot de música: links, comandos, fila, yt-dlp/ffmpeg e o WebRTC do robô
│       ├── static.ts        Entrega o build do site em produção (com política de segurança)
│       ├── db/              Cliente Prisma e conversão linha ↔ modelo de domínio
│       ├── generated/       Cliente gerado pelo `prisma generate` (fora do Git)
│       ├── permissions.ts   Cálculo de permissões efetivas por canal
│       ├── seed.ts          Espaços e canais de demonstração (só com o banco vazio)
│       └── realtime/
│           ├── chat.ts      Entrar no espaço, histórico, busca, mensagens, menções, digitação
│           ├── presence.ts  Online / ausente / não perturbe / indisponível
│           ├── voice.ts     Lista das salas, quem transmite e quem assiste, repasse de sinalização WebRTC
│           ├── membership.ts
│           ├── guards.ts    Validação de payload e permissão
│           └── types.ts     Tipos do socket e nomes das salas
└── client/src/
    ├── state/realtime/      Socket + reducer + ações (fonte única de estado), dividido por assunto:
    │   ├── state.ts, types.ts        O formato do estado, e as ações do reducer (`Action`) e dos componentes (`RealtimeActions`)
    │   ├── reducer/                  session.ts (conexão, espaços, canais), messages.ts, voice.ts; index.ts encaminha cada ação
    │   ├── actions/                  navigation.ts, messages.ts, voice.ts (reunidas em index.ts; faltar uma é erro de compilação)
    │   ├── socket-events.ts          Cada evento do servidor vira uma ação do reducer ou uma notificação
    │   ├── effects.ts                Não lidas, título da janela e sincronia da voz
    │   └── provider.tsx, context.ts  O `RealtimeProvider`, `useRealtime` e o que as ações compartilham
    ├── state/selectors.ts
    ├── lib/voice/           Voz, câmera e tela: manager.ts é a chamada; o resto, um assunto por arquivo (ver index.ts)
    ├── lib/uploads.ts       Envio de anexos (imagens e arquivos) com progresso
    ├── lib/socket.ts, identity.ts, format.ts
    └── components/
        ├── layout/AppShell.tsx   Layout de três colunas
        ├── SpaceRail.tsx         Coluna 1: espaços + mensagens diretas
        ├── ChannelSidebar.tsx    Coluna 2: categorias recolhíveis, # texto e 🔊 voz
        ├── ChatPanel.tsx         Coluna 3: cabeçalho, mensagens, campo de texto
        ├── MemberList.tsx        Membros online / indisponíveis à direita
        ├── MessageContent.tsx    Texto formatado, menções, imagens e arquivos de uma mensagem
        ├── MentionAutocomplete.tsx  Sugestões ao digitar "@"
        ├── CallView.tsx          Mosaico da chamada: câmeras, avatares e cartões de quem está ao vivo
        ├── StreamStage.tsx       Transmissão de tela no painel central (assistir ou prévia)
        ├── Search.tsx            Caixa de busca do cabeçalho e painel de resultados
        ├── settings/             Configurações: voz e vídeo, sons, atalhos, aparência e app de desktop
        ├── ScreenShareDialog.tsx Qualidade da transmissão antes do seletor do navegador
        ├── VoiceStatusBar.tsx, UserPanel.tsx, MessageList.tsx, MessageInput.tsx ...
```

## Tempo real

Cada aba mantém uma conexão socket.io. O cliente tenta o WebSocket primeiro e cai para o polling HTTP se ele for bloqueado
(`client/src/lib/socket.ts`: `transports: ['websocket', 'polling']` com `tryAllTransports`); atrás de VPN, antivírus ou
proxy o polling inicial era o que falhava com "xhr poll error". Quando a conexão falha, o aviso do topo troca as mensagens
técnicas do socket.io por uma frase em português (`shared/src/connection-error.ts`); a mensagem original fica na dica
(`title`) do aviso. Os eventos vão para salas do socket.io:

| Sala | Recebe |
|---|---|
| `space:{id}` | presença, novos membros, lista das salas de voz |
| `channel:{id}` | mensagens e "digitando" (o socket só entra nos canais que pode ler) |
| `voice:{id}` | saída de participantes da chamada |
| `user:{id}` | todas as abas de um usuário: mensagens diretas, menções, "digitando" e presença de quem conversa com ele |

Todo evento do cliente é validado no servidor: tipo do payload, existência do canal e permissão.

### Limites de ritmo

O servidor segura quem manda eventos rápido demais (`server/src/rate-limit.ts`, janela deslizante por pessoa, não por
aba: abrir várias abas não multiplica o limite). Os números ficam em `createRateLimits()`:

| O quê | Limite |
|---|---|
| Mensagens, enquetes e roletas | 30 a cada 10 s e 200 a cada 5 min |
| Edições / reações / votos | 30 a cada 10 s / 20 a cada 5 s / 30 a cada 5 s |
| Buscas / histórico e leituras | 10 a cada 10 s / 40 a cada 10 s |
| "Digitando" / presença / marcar como lido | 15 / 10 / 60 a cada 10 s |
| Entrar em chamada / estado da voz | 10 a cada 30 s / 40 a cada 10 s |
| Sinais WebRTC | 600 a cada 10 s |
| Criar espaço | 5 a cada 10 min |
| Contas novas | 15 por hora por endereço e 100 por hora no total |
| Tentativas de login | 30 por minuto por endereço |
| Janelas abertas | 20 por conta; 12 envios de arquivo em andamento por pessoa |

Quem passa do limite recebe `{ ok: false, error: 'Devagar: …' }` nos eventos com resposta; "digitando", presença, lido,
estado da voz e sinais são descartados em silêncio. Sair da chamada, parar de transmitir e deixar de assistir nunca são
limitados. O endereço do cliente vem de `X-Forwarded-For` (o último item) quando a conexão chega de um proxy, como o
Traefik do Dokploy; conexões de `localhost` (desenvolvimento e testes) não entram nos limites por endereço.

## Login

Na primeira vez, a pessoa escolhe um **nome** e um **PIN de 4 dígitos**: se o nome estiver livre, a conta é criada na hora;
se já existir, o PIN precisa bater. Maiúsculas e espaços sobrando não importam ("Ana" e " ana " são a mesma conta).
Depois disso o navegador guarda um token de sessão que **não expira**, e a pessoa fica sempre conectada.

- O login é um `POST /login` no servidor; o socket.io só aceita conexões com um token de sessão válido.
- O banco guarda o hash do PIN (scrypt com sal) e só o hash SHA-256 dos tokens.
- Com só 10 mil PINs possíveis, depois de 5 erros seguidos o nome fica bloqueado por 1 minuto.
- O nome do robô ("Coreto") é reservado.
- Se o servidor não reconhecer mais a sessão guardada (por exemplo, depois de apagar o banco), a tela de login volta sozinha.
- Contas da versão anterior, de antes do PIN, continuam logadas no navegador onde foram criadas.

## Foto de perfil

Em Configurações, Perfil, cada pessoa escolhe a própria foto (ou volta para a letra). O site recorta o quadrado do meio,
reduz para 256 px e envia só isso; o servidor aceita PNG, JPEG ou WebP de até 512 px e 256 KB (`shared/src/avatar.ts`).
A foto fica no banco (tabela `Avatar`), então entra no backup diário, e é apagada junto com a conta.

- `POST /avatar` (corpo = a imagem) e `DELETE /avatar`, com `Authorization: Bearer <token>`; `GET /avatars/<id>` serve.
  O id muda a cada troca, então o navegador pode guardar a imagem para sempre.
- Evento `user:updated` para quem divide um espaço ou uma conversa com a pessoa.

## Recado

Em Configurações, Perfil, cada pessoa pode deixar uma frase de até 60 letras que aparece embaixo do nome na lista de membros e nas
mensagens diretas (coluna `User.note`, evento `account:note`, aviso `user:noted`). Fica até ser trocada ou tirada.

## Som de entrada e apertar para falar

- **Som de entrada.** No quadro de som, a porta de cada som o escolhe para tocar quando a pessoa entra numa chamada daquele
  espaço (`settings.entranceSounds`, só no aparelho). Sai pelo microfone, como os outros sons do quadro, depois que as conexões
  com a sala abrem (até 4 s de espera), por no máximo 6 s e uma vez por minuto. Voltar de uma queda ou de uma atualização não toca.
- **Apertar para falar.** Com uma combinação em `keybinds.pushToTalk`, o microfone fica fechado e abre só enquanto ela está apertada
  (e 200 ms depois de soltar, para não cortar o fim da frase). Os outros não veem a pessoa como mutada. O app de desktop recebe
  esse atalho com o nome `holdMute`, o único que ele avisa ao soltar, então funciona nos jogos desde a 0.8.0; por isso "Mutar
  enquanto segura" não vale ao mesmo tempo.

## Apelido

Em Configurações, Perfil, cada pessoa pode ter um apelido: o nome que os outros veem no lugar do nome da conta. O nome da
conta (o de entrar) e o PIN não mudam. Vazio, ou igualzinho ao nome da conta, tira o apelido.

- A coluna `User.nickname` guarda o apelido; `User.displayName` segue sendo o nome da conta, como foi digitado ao criá-la.
  O servidor mantém na memória os dois: o `User` que vai aos clientes traz o apelido (quando há) em `displayName`, e o nome da
  conta fica no `Store` (`store.accounts.nameOf`), que a pessoa recebe em `session:ready.accountName`.
- O **administrador geral** (`SUPER_ADMIN_NAMES`) e a existência de uma conta valem pelo nome da conta, nunca pelo apelido:
  trocar o próprio apelido não tira o poder de ninguém, e ficar com o nome de um administrador não dá poder nenhum.
- Ninguém pode ficar com o nome da conta de outra pessoa (nem do robô) nem com o apelido dela, e uma conta nova não pode nascer
  com o apelido de alguém. Maiúsculas, acentos e espaços não contam na comparação.
- Evento `account:rename` (pedido, com resposta) e `user:renamed` para quem divide um espaço ou uma conversa com a pessoa e
  para as outras abas dela. No máximo 5 trocas a cada 10 minutos.

## PIN e saída da conta

Em Configurações, "PIN e saída", a pessoa troca o próprio PIN e sai da conta.

- **Trocar o PIN** (`account:change-pin`): confere o PIN de agora, e o novo precisa ter 4 números e ser diferente. Errar o PIN
  de agora conta nas mesmas tentativas do login (`LoginThrottle`, por nome de conta): cinco erros travam os dois por um minuto.
  Ao trocar, **as sessões das outras janelas e aparelhos acabam** (só a deste token fica, com as abas que dividem o token): quem
  trocou para tirar alguém de dentro da conta espera isso. Quem estava lá recebe `session:ended` e volta para a tela de entrar.
- **Sair da conta** (`account:logout`): apaga a sessão (o token), derruba as outras abas do mesmo navegador (mesmo token) e
  desconecta a janela. Os outros aparelhos continuam. Nada da conta se perde: entrando de novo com o nome e o PIN, volta tudo.
- No máximo 10 pedidos de troca de PIN a cada 10 minutos por pessoa.

## Criar, editar e excluir

- **Espaço:** o botão **+** no fim da barra de espaços. Qualquer pessoa pode criar; quem cria vira dono (todas as
  permissões). O espaço nasce com as categorias "Canais de texto" e "Canais de voz", o canal `#geral` e a sala "Geral".
  Como todo espaço é público, todos os usuários viram membros na hora e recebem o espaço pelo evento `space:created`.
- **Editar ou excluir espaço:** a engrenagem no cabeçalho da lista de canais. Renomear exige `ADMINISTRATOR` (o dono tem);
  excluir é só para o dono e pede que o nome do espaço seja digitado para confirmar. A exclusão apaga em cascata cargos,
  categorias, canais, mensagens e membros, desconecta quem estava numa sala de voz do espaço e manda quem estava nele
  para outro espaço. Os espaços de demonstração pertencem ao robô, então ninguém os edita nem exclui.
- **Canal:** o **+** no cabeçalho da lista de canais ou ao lado de cada categoria. Só aparece para quem tem
  `MANAGE_CHANNELS` no espaço (dono, administradores ou cargos com essa permissão), e o servidor confere de novo.
  Nomes de canais de texto são normalizados (`Dúvidas Gerais` → `#dúvidas-gerais`, ver `shared/src/names.ts`).
  Quem está com o espaço aberto recebe o canal pelo evento `channel:created`, com as próprias permissões, e só se puder vê-lo.
- **Editar ou excluir canal:** a engrenagem que aparece ao passar o mouse sobre o canal, com a mesma exigência de
  `MANAGE_CHANNELS`. Dá para mudar nome, tópico (só canais de texto) e categoria; ao mudar de categoria, o canal vai para o
  fim dela. Excluir pede confirmação e apaga também as mensagens do canal (`onDelete: Cascade` no banco). Quem estava
  numa sala de voz excluída é desconectado com um aviso, e quem estava lendo um canal excluído vai para outro canal de texto.

## Histórico e edição de mensagens

- **Histórico completo:** cada canal ou conversa abre com as 50 mensagens mais recentes. Ao rolar até perto do topo, a
  página anterior é buscada (`channel:history` com `before`) e entra em cima sem a leitura pular. A mensagem de
  boas-vindas só aparece quando o histórico chega de fato ao começo.
- **Editar:** só o autor, passando o mouse sobre a mensagem e clicando no lápis. Enter salva, Esc cancela; a mensagem
  ganha "(editada)" para todos (`message:edit` → `message:updated`).
- **Apagar:** o autor apaga as próprias mensagens, com confirmação. Em canais, quem tem `MANAGE_MESSAGES` (o dono do
  espaço, por exemplo) também apaga as dos outros; em conversas diretas, cada um só apaga as suas
  (`message:delete` → `message:deleted`).

## Respostas e reações

Passando o mouse numa mensagem aparecem os botões **Reagir** e **Responder**.

- **Responder:** o campo de texto mostra "Respondendo a Fulana: ..." (Esc ou o X cancelam) e a mensagem enviada leva
  um resumo da original acima do texto; clicar nele rola até a original (ou carrega o trecho do histórico onde ela
  está) e a destaca. Quem foi respondido é avisado como numa menção (a bolinha de menções do canal, e a linha fica
  destacada). Se a original é apagada, a resposta continua e mostra "Mensagem original apagada"; se é editada, o
  resumo acompanha. Só se responde a mensagens do mesmo canal ou conversa. No banco é `Message.replyToId`, sem chave
  estrangeira de propósito (apagar a original não apaga as respostas); o servidor busca os resumos de uma página
  inteira de uma vez.
- **Reações:** um emoji por clique (o seletor traz 24; `shared/src/emoji.ts` aceita qualquer emoji único, com tom de
  pele, bandeira ou junção). Cada emoji vira um botão com a contagem, destacado se você reagiu, e clicar de novo tira a
  sua. Até 20 emojis diferentes por mensagem e 20 reações a cada 5 segundos por conexão. Vale em qualquer lugar onde
  você pode ler (como no Discord, dá para reagir em canais só de leitura, como #avisos). A tabela é `Reaction`
  (mensagem, pessoa, emoji), e some junto com a mensagem. Os eventos são `reaction:toggle` (pedido) e
  `message:reactions` (a lista inteira da mensagem, para todos que veem o canal).

## Enquetes e roletas

O botão de gráfico, ao lado do clipe no campo de texto, cria uma **enquete** ou uma **roleta** num canal ou numa
conversa direta. As duas são mensagens comuns (aparecem no histórico, contam como não lidas, dá para responder e
reagir, e apagar quem criou ou quem modera); o texto da mensagem é a pergunta da enquete ou o título da roleta, então
a busca e as respostas funcionam como sempre. Não dá para editar: apague e crie de novo.

- **Enquete:** uma pergunta (até 200 letras) e de 2 a 10 opções (até 100 letras cada, sem repetir). Cada opção é um
  botão com a barra de votos; um clique vota, outro tira o voto, e passar o mouse mostra quem votou. Por padrão vale
  uma resposta só (votar em outra opção troca o voto); com "Permitir marcar várias respostas", cada opção marcada é um
  voto. Quem criou (ou quem tem MANAGE_MESSAGES) encerra a enquete: os votos ficam, mas não entram mais. Vota quem pode
  ler o canal, como nas reações. Eventos: `poll:create`, `poll:vote`, `poll:close` e `poll:updated` (a enquete inteira,
  para todos que veem o canal). Tabelas `Poll`, `PollOption` e `PollVote`; o voto é gravado travando a enquete, para
  duas abas da mesma pessoa não deixarem duas respostas numa enquete de uma só.
- **Roleta:** um título opcional e de 2 a 50 opções, escritas uma por linha (até 60 letras cada; repetir uma opção dá
  mais fatias, e mais chance, a ela). Qualquer pessoa do canal gira, **uma vez só**: o servidor sorteia a opção com
  `crypto.randomInt` e grava o resultado (`Roulette.resultIndex`), então ninguém escolhe nem prevê, e dois giros ao
  mesmo tempo dão um resultado só. Todo mundo que está vendo recebe `roulette:spun` e anima a roda por 5 segundos até
  a mesma opção (onde o ponteiro cai dentro da fatia varia por pessoa, só por estética); quem abre o canal depois vê a
  roda já parada no resultado. "Nova roleta com essas opções" abre o formulário com os mesmos textos. Com mais de 30
  opções a roda fica só com as cores, e a lista "N opções" embaixo dela diz quais são.
- Os limites e a conferência do que a pessoa escreveu ficam em `shared/src/polls.ts`, usados pelo formulário e pelo
  servidor; a conta do ângulo da roda (`wheelAngle`, `sliceAt`) também. Votos, encerramentos e giros têm limite de 30
  a cada 5 segundos por conexão.

## Mensagens fixadas

Passando o mouse numa mensagem aparece o alfinete: um clique fixa (ou desafixa). A mensagem fixada ganha o selo "Fixada" e
entra na lista do botão de alfinete no cabeçalho do canal ou da conversa, que abre ao lado da conversa: cada item mostra
quem escreveu, o texto, "Fixada por ..." e o botão **Desafixar**, e clicar nele leva até a mensagem no histórico.

- Quem pode escrever no canal (ou participa da conversa direta) fixa e desafixa: num grupo de amigos ninguém tem cargo de moderação.
  No máximo 50 fixadas por canal ou conversa (`MAX_PINS_PER_CHANNEL`).
- No banco, `Message.pinnedAt` e `pinnedById` (sem chave estrangeira). Apagar a mensagem a desafixa sozinha.
- Eventos: `message:pin` e `pins:list` (pedidos) e `message:pinned` (para todos que veem o canal); o painel se recarrega
  quando o contador `pinsVersion` do canal sobe (fixar, desafixar, editar ou apagar uma fixada).

## Mensagens não lidas e notificações

- **Não lidas.** Cada canal e cada conversa direta mostra quantas mensagens de outras pessoas chegaram depois da
  última vez que você leu: o nome fica em negrito com um contador cinza (as menções continuam no contador vermelho),
  o ícone do espaço ganha um indicador à esquerda e o das mensagens diretas, o contador vermelho. O título da janela
  mostra o total, "(3) Coreto". Conta como lido quando o canal está aberto, o chat à vista (sem transmissão nem chamada
  por cima) e a janela em primeiro plano; fora disso, as mensagens que chegam ficam não lidas.
- **Onde fica guardado.** A tabela `ReadState` (pessoa, canal ou conversa, até quando leu) vale em qualquer aparelho e
  sobrevive a reinícios. O servidor conta no banco quando a pessoa entra (`session:ready.unread`) e avisa cada mensagem
  nova na sala pessoal de quem a lê (`unread:bump`), por isso o contador também anda nos outros espaços; o site avisa
  que leu com `read:mark`. A migração deixa tudo que já existe como lido; canais e conversas criados depois contam a
  partir de quando a pessoa entrou no espaço ou a conversa começou.
- **Notificações do sistema.** Com o Coreto fora de vista (outro programa, minimizado ou na bandeja), chega um aviso
  do Windows para mensagem direta de outra pessoa e para menção ou resposta a você num canal (`shared/src/notify.ts`
  decide). Não vale para robôs, para as suas mensagens nem com o status em Não perturbe. Clicar abre a conversa e, no app
  de desktop a partir da 0.6.0, também traz a janela de volta da bandeja ou da barra de tarefas (`focusWindow`). Em Configurações → Notificações dá para desligar ou esconder o texto. No app de desktop as
  notificações já vêm liberadas; no navegador é preciso permitir uma vez. Menções em outro espaço, cujas mensagens o
  site não recebe, geram um aviso genérico ("Você foi mencionado").
- **Silenciar canal.** O sino no alto do canal o silencia: ele não notifica mais (nem menções), não fica em negrito e não
  conta no título da janela nem no indicador do espaço. O contador vermelho de menções continua. A escolha é de cada aparelho
  (`notifications.mutedChannels`, em `client/src/lib/settings.ts`).

## Pré-visualização de links

Embaixo de uma mensagem com link aparece um cartão do **primeiro** link (o mesmo que a mensagem mostra como clicável;
links dentro de código não contam): site, título, descrição e imagem de destaque da página (tags Open Graph, com
`<title>` e a descrição comum como reserva). Link do YouTube usa o oEmbed deles (título, canal e capa). Um link que é uma
imagem ou **GIF** (`.png`, `.jpg`, `.gif`, `.webp`, inclusive de Giphy e similares) aparece como a própria imagem. Dá para
desligar em Configurações → Aparência. O site pede o cartão com `link:preview` (só uma vez por link) e o servidor
guarda o resultado na memória por 1 hora (10 minutos quando não há o que mostrar).

Como o servidor visita endereços que estranhos escrevem, as defesas ficam em `server/src/embeds/`:
- **Só a internet pública.** O nome do site é resolvido no servidor e todos os endereços precisam ser públicos
  (`address.ts` recusa a própria máquina, a rede interna da VPS, o endereço de metadados da nuvem, IPv4 escondido em
  IPv6, NAT64, 6to4 etc.); a conexão vai para o IP já conferido (sem "DNS rebinding"). Só `http`/`https`, portas 80 e 443,
  sem usuário e senha no endereço; cada redirecionamento (no máximo 3) passa pelas mesmas conferências.
- **Só links que estão numa mensagem que a pessoa lê.** O pedido leva o id da mensagem; o servidor confere a permissão
  de leitura e que o link é exatamente o primeiro dela, então não serve de "visitador" de endereços à escolha.
- **Limites.** 8 segundos por busca, 512 KB de HTML, 4 MB por imagem (também depois de descomprimir), 6 buscas ao mesmo
  tempo e 40 pedidos a cada 10 segundos por conexão.
- **Imagens pelo servidor.** O navegador nunca visita o site de origem (que veria o IP de quem lê, e a política de
  segurança do Coreto não permitiria): a imagem sai em `/embed-image/<id>`, com o tipo conferido pelos bytes (só PNG,
  JPEG, GIF e WebP, nunca SVG nem HTML), `nosniff` e uma política que não executa nada.
- **Só texto.** O título e a descrição são mostrados como texto puro, nunca como HTML.

## Formatação, menções e anexos

- **Formatação:** `**negrito**`, `*itálico*` ou `_itálico_`, `~~riscado~~`, `` `código` `` e blocos com três crases
  (` ```ts ` na primeira linha indica a linguagem). Links `http(s)://` viram clicáveis; `\*` escreve um asterisco.
  O parser fica em `shared/src/markup.ts` e gera uma árvore, nunca HTML, então não há como injetar marcação.
- **Menções:** digite `@` e parte do nome; escolha com as setas e Enter/Tab (ou o mouse). A mensagem guarda `<@id>`,
  então renomear alguém não quebra menções antigas. Quem é mencionado num canal recebe `mentions:update` em todas as
  abas, mesmo estando em outro espaço: o canal e o espaço ganham um contador vermelho, e a mensagem aparece destacada.
  As menções não vistas ficam no banco (tabela `Mention`) e somem quando a pessoa abre o canal (`mentions:ack`). Só
  conta quem enxerga o canal; o autor, robôs e menções dentro de código ficam de fora. Editar a mensagem tira a menção
  de quem saiu do texto e avisa só quem entrou. Em conversas diretas a menção só destaca o texto.
- **Anexos (imagens e arquivos):** até 4 por mensagem, **qualquer tipo de arquivo, até 50 MB cada**. Anexe pelo clipe,
  colando (Ctrl+V) ou arrastando para a conversa. Cada anexo sobe na hora para `POST /uploads` (com barra de progresso) e o
  id vai junto no `message:send`. O servidor grava o arquivo direto no disco, sem guardá-lo inteiro na memória, e
  reconhece **imagens** (PNG, JPEG, GIF e WebP, até 8 MB) pelo conteúdo, não pela extensão: elas aparecem na conversa, com as
  dimensões guardadas para o site reservar o espaço, e abrem ampliadas ao clique. Todo o resto é um **arquivo**: aparece como
  um cartão (ícone do tipo, nome e tamanho) com o botão de baixar. `.exe`, `.bat`, `.js` e outros que rodam no computador
  ganham o aviso "só abra se confiar"; `shared/src/files.ts` decide ícones e avisos.
- **Vídeo e áudio:** um arquivo `.mp4`, `.m4v`, `.mov` ou `.webm` toca na conversa (`<video>`), e `.mp3`, `.wav`, `.ogg`,
  `.opus`, `.m4a` ou `.flac` também (`<audio>`), com o botão Baixar do lado. O site decide só pela extensão do nome
  (`playableKind`, em `shared/src/media.ts`), e o **servidor confere o conteúdo** (`sniffMedia`, os primeiros 64 bytes) toda vez
  que serve o arquivo: só o que tem cara de MP4/MOV/WebM/MP3/OGG/WAV/FLAC sai como mídia (`Content-Type` do formato e
  `inline`, com `Accept-Ranges: bytes` e respostas `206` a `Range`, para pular no vídeo). Se o arquivo não toca, o cartão de
  baixar toma o lugar. Nada muda no banco: o anexo segue sendo "um arquivo" (`application/octet-stream`), então vale também
  para o que já foi enviado antes.
- **Segurança dos arquivos:** o que não é imagem nem vídeo/áudio reconhecido pelo conteúdo NUNCA é servido para o navegador
  abrir (um `.html` ou `.svg` rodaria dentro do site, com acesso à sessão de quem abrir). Sai sempre como
  `application/octet-stream`, `Content-Disposition: attachment`,
  `nosniff` e `Content-Security-Policy: sandbox`, qualquer que seja a extensão ou o tipo que o navegador declarou. O nome é
  limpo (sem caminho, sem caracteres de controle nem os que invertem a direção do texto, usados para disfarçar um `.exe` de imagem) e a extensão original
  fica. Uma imagem de verdade continua sendo imagem mesmo com nome de outro tipo (`gato.gif` que é PNG vira `gato.png`).
- **Espaço:** o servidor recusa novos anexos quando todos juntos passam de `UPLOAD_QUOTA_MB` (padrão 10 GB). Apagar a
  mensagem apaga o arquivo; anexos enviados e nunca usados, arquivos de canais ou espaços excluídos e envios interrompidos
  são limpos ao iniciar e a cada hora. Os arquivos ficam em `server/uploads` (`UPLOAD_DIR`).
- **Validade:** 20 dias depois do envio (`ATTACHMENT_RETENTION_DAYS`, em `shared/src/protocol.ts`), a limpeza apaga o
  **arquivo** do disco e marca o anexo como vencido (`Attachment.expiredAt`). A mensagem e o nome do arquivo ficam, com um
  aviso "apagado depois de 20 dias" no lugar da imagem ou do cartão; o link deixa de funcionar (404) e o tamanho deixa de
  contar na cota. O espelho do backup guarda as imagens até 8 MB por até 30 dias de idade, então elas saem dele um pouco
  depois. Para mudar o prazo, troque a constante e faça o deploy. **Canal que guarda tudo:** quem gerencia canais liga
  "Guardar os arquivos e fotos para sempre" em Editar canal (`Channel.keepFiles`, só canal de texto); a limpeza
  (`sweepUploads`) pula os anexos das mensagens desse canal, que continuam contando na cota. Desligar a opção volta a valer o
  prazo: o que já passou de 20 dias é apagado na limpeza seguinte (de hora em hora). O link de um anexo é aleatório e não
  exige login, como num CDN: quem tem o link baixa o arquivo. A busca tem os filtros "Com imagem" e "Com arquivo".
- **Envio em pedaços (limite de tempo do proxy):** o Traefik do Dokploy corta qualquer pedido que leve mais de 60 s para
  chegar (`readTimeout` padrão de 60 s, que vale para o corpo inteiro: conferido em 2026-11-14, o `traefik.yml` do
  servidor não o altera). Um arquivo de 40 MB passa disso para quem tem upload abaixo de ~5 Mb/s. Por isso o site envia
  qualquer arquivo acima de 2 MB (`UPLOAD_CHUNK_BYTES`) em vários `POST /uploads` de 2 MB, cada um levando poucos
  segundos. Cada pedaço traz `X-Upload-Id` (UUID escolhido pelo site), `X-Upload-Offset` e `X-Upload-Total`; o servidor
  (`handleChunk` em `server/src/uploads.ts`) grava no `<id>.part` na posição certa, só aceita o pedaço que começa onde o
  arquivo termina (senão responde 409 com `received`, de onde continuar), só deixa continuar quem começou o envio, e no
  último pedaço faz o mesmo que um envio único (cota, reconhece imagem, registra o anexo). O site repete um pedaço até 4
  vezes se a conexão cair. Sem `X-Upload-Id` o `POST /uploads` continua sendo um envio único (clientes antigos). Envios
  parados há mais de 1 hora são apagados pela limpeza. Não é preciso mexer no Traefik.

## Configurações

A engrenagem ao lado do seu nome, embaixo à esquerda, abre as Configurações em tela cheia (Esc fecha). Tudo fica
guardado no aparelho (`localStorage`), porque o microfone do notebook não é o mesmo do celular.

- **Voz e vídeo:**
  - microfone, saída de áudio (onde o navegador permite escolher) e câmera;
  - volume do microfone e das chamadas, os dois até 200% (no das chamadas, o elemento de áudio vai até 100% e o que passa
    disso é ganho do Web Audio em `RemoteVoice`, somado ao volume de cada pessoa; muito alto pode distorcer);
  - cancelamento de eco, controle automático de ganho e **cancelamento de ruído com IA** (ligado por padrão): o
    [RNNoise](https://github.com/xiph/rnnoise), pelo pacote `@jitsi/rnnoise-wasm`, roda num AudioWorklet
    (`client/src/lib/noise-suppressor.worklet.js`) e tira teclado, ventilador e barulho de fundo, deixando a voz
    (atraso de ~10 ms). Com ele ligado, a supressão de ruído do navegador fica desligada, porque dois filtros em
    sequência estragam a voz. O WebAssembly pede `'wasm-unsafe-eval'` no `script-src` do servidor (só WebAssembly, não
    libera `eval` de texto);
  - **sensibilidade de entrada**, como no Discord: com a detecção automática ligada o microfone fica sempre aberto;
    desligada, só passa o que ultrapassa o nível escolhido (−100 a 0 dB), com a voz fechando devagar para não cortar o
    fim das frases. O teste do microfone mostra o nível em dB com a marca da sensibilidade (a barra fica cinza quando a
    porta está fechada) e permite se ouvir;
  - prévia da câmera.

  Tudo vale **no meio da chamada**. O microfone passa por um circuito de áudio próprio (fonte → ganho → porta de ruído →
  saída fixa): trocar de microfone ou de processamento só troca a fonte, sem renegociar com ninguém. A porta de ruído
  roda numa thread de áudio (`client/public/mic-gate.worklet.js`), então não perde o ritmo com a janela em segundo
  plano. Se o dispositivo escolhido for desconectado, o Coreto usa o padrão do sistema.
- **Volume por pessoa:** botão direito em alguém da sua chamada (na barra lateral ou no mosaico) abre o volume só seu,
  de 0 a 200%, e "Silenciar para mim". Fica guardado por pessoa neste aparelho. A voz recebida passa por um ganho próprio
  antes de tocar, o que permite passar de 100%.
- **Mutar e tirar da chamada:** no mesmo menu, qualquer pessoa da chamada pode **Mutar para todos** (fecha o microfone de
  quem o esqueceu aberto; a pessoa abre de novo quando quiser) ou **Tirar da chamada** (ela pode entrar de novo). O aviso diz
  quem fez. O servidor só aceita de quem está na mesma chamada (nunca no robô de música nem em quem está com máscara), com
  limite de 10 por minuto. Quem fecha o microfone é o próprio aparelho da pessoa, porque a voz vai direto entre os navegadores.
- **Qualidade da voz:** a voz entre pessoas vai em Opus mono a **64 kbps** com correção de perda (FEC) e sem DTX
  (`withVoiceOpus`, em `shared/src/opus-sdp.ts`, aplicado ao SDP de toda oferta e resposta; o padrão do navegador é 32 kbps, que
  deixa a voz com cara de "lata"). O bot de música segue em estéreo a 128 kbps. Mais que 64 kbps quase não melhora a fala, e na
  malha P2P cada pessoa envia uma cópia para cada outra.
- **Volume das vozes sem ajuste automático:** o Coreto não mexe sozinho no volume de ninguém. O controle automático de ganho do
  navegador fica sempre desligado (`microphoneConstraints`), e até 100% a voz recebida toca como chegou. Acima de 100% (volume
  por pessoa ou volume geral) entra um limitador suave (curva `softLimit`, `shared/src/voice-level.ts`) que impede o ganho extra
  de estourar. Trocar a supressão de ruído no meio da chamada solta o microfone antes de reabrir: com ele aberto, o Chrome
  ignora o processamento novo.
- **Sons:** avisos sintetizados na hora (sem arquivos) quando você entra ou sai da chamada, alguém entra ou sai, alguém
  começa ou para de assistir à transmissão que você faz ou assiste, e quando você muta ou ensurdece. Dá para desligar,
  ajustar o volume e ouvir cada um. Ensurdecido, você não ouve ninguém entrar ou sair. A regra de qual som tocar fica em
  `shared/src/call-sounds.ts`, com testes.
- **Atalhos:** teclas ou botões do mouse (o do meio e os laterais) para ativar/desativar o microfone e o som, para parar os
  sons do quadro e para **mutar enquanto segura** (fecha o microfone ao apertar e volta como estava ao soltar; quem já
  estava mutado continua mutado, regra em `MuteHold`, `shared/src/keybinds.ts`). Clique em Gravar e aperte a tecla ou as teclas juntas
  (até 4), como `V` ou `Shift + V`. Uma combinação é de um atalho só: dar a outro a passa para ele, sem perguntar. Na janela valem para qualquer combinação, mas só durante uma chamada, e uma tecla
  sem Ctrl/Alt/Win não dispara enquanto você digita num campo de texto. **No app de desktop** (a partir da 0.7.0),
  qualquer combinação, até uma tecla sozinha como `V`, vale em **qualquer programa, inclusive jogos em tela cheia**
  (leitor de teclado nativo, veja "Atalhos em jogos" acima); a tela diz como cada atalho está valendo. Com o Coreto em
  foco e você digitando, uma tecla sem Ctrl/Alt/Win continua sendo texto. Nas versões 0.4.0 a 0.6.0, só as combinações
  com um modificador e uma tecla comum, como `Ctrl + Shift + M`, valiam com o Coreto em segundo plano (`globalShortcut`
  do Electron), e não chegavam a jogos em tela cheia.
- **Aparência:** tamanho do texto das mensagens (12 a 20 px) e modo compacto (uma linha por mensagem, sem avatar).
- **App de desktop** (só no app): versão, estado da atualização com "Verificar agora" e "Reiniciar e atualizar", e
  "Abrir o Coreto ao ligar o computador". O site fala com o app por uma ponte mínima (`desktop/src/preload.cjs`), e o
  app confere em cada pedido se ele veio do servidor do Coreto.
- **Novidades:** depois que o site atualiza, uma janelinha "O que há de novo" mostra, **uma vez só**, o que a pessoa ainda não
  viu (até 3 entradas, da mais nova para a mais antiga). Não aparece no meio de uma chamada (espera ela acabar), nem para quem
  acabou de criar a conta (tudo é novidade para ela). O que já foi visto fica no navegador (`coreto.news.seen`), e a seção
  **Novidades** das configurações guarda o histórico. **A lista é escrita à mão em `shared/src/changelog.ts`**: a cada mudança
  que as pessoas notam, ponha uma entrada nova no começo, com um `id` novo (a data), em linguagem de quem usa. Um teste confere
  o formato (ids únicos, em ordem, textos curtos).

## Busca

A caixa **Buscar** no cabeçalho procura em todos os canais de texto que você vê no espaço, ou na conversa direta aberta.
Enter abre os resultados à direita, da mensagem mais recente para a mais antiga, com as palavras destacadas. Todas as
palavras precisam aparecer, sem diferenciar acentos nem maiúsculas ("orcamento" encontra "Orçamento"). Os filtros
**De** (autor), **Em** (canal), **Com imagem** e **Com link** funcionam sozinhos ou junto com o texto.

Clicar num resultado abre a conversa já rolada até a mensagem, que pisca por um instante, mesmo que ela seja antiga:
`message:context` traz a mensagem com as vizinhas. A lista fica "parada no passado". Rolar até o fim carrega as
seguintes (`channel:history` com `after`), e o aviso **Ir para as mais recentes** volta ao presente. Mensagens novas
que chegam nesse meio-tempo aparecem ao voltar.

No banco, cada mensagem guarda `searchText`, o conteúdo sem acentos, minúsculo e sem os ids das menções
(`shared/src/search.ts`), com um índice trigram (`pg_trgm`) que acelera a busca por trecho. O servidor só busca nos
canais em que a pessoa tem `VIEW_CHANNEL` e nas conversas diretas de que ela participa.

## Mensagens diretas

Clique em alguém na lista de membros para abrir uma conversa privada. Só é possível conversar com quem participa de
pelo menos um espaço em comum com você, e robôs não recebem mensagens diretas. A conversa só aparece para a outra pessoa
quando a primeira mensagem chega. Ela usa os mesmos eventos dos canais (`channel:history`, `message:send`,
`typing:start`) com o id da conversa no lugar do id do canal; o evento `dm:upsert` avisa sobre conversas novas ou
atualizadas. O ícone de mensagens diretas na barra de espaços mostra quantas mensagens ainda não foram lidas.

## Persistência

O banco é PostgreSQL, acessado pelo Prisma 7 (`@prisma/adapter-pg`). Comandos úteis, rodados a partir da raiz:

| Comando | O que faz |
|---|---|
| `npm run db:migrate -w server` | Cria uma migration a partir de mudanças no `schema.prisma` e aplica (desenvolvimento) |
| `npm run db:deploy -w server` | Só aplica as migrations existentes (produção) |
| `npm run db:studio -w server` | Abre o Prisma Studio para ver e editar os dados |

O que vai para o banco: usuários, sessões (só o hash SHA-256 do token), espaços, cargos, categorias, canais, sobrescritas
de permissão, membros, conversas diretas, mensagens, menções não vistas e os dados dos anexos (os arquivos ficam em disco). Presença e estado das salas de voz são efêmeros e ficam só em memória.

Ao iniciar, o servidor carrega a estrutura (tudo menos as mensagens) para a memória, porque as permissões são checadas a
cada evento. Toda escrita vai primeiro ao banco e depois atualiza a memória. As mensagens nunca ficam em memória: são
gravadas e paginadas direto no banco. Isso funciona com **uma instância** do servidor; para rodar várias, a memória de
cada uma precisaria ser invalidada (por exemplo, com Redis pub/sub) e o socket.io precisaria de um adaptador compartilhado.

## Permissões

`Role.permissions` é um bitfield (`shared/src/permissions.ts`). Cada canal tem `overwrites` com `allow`/`deny` para um cargo ou membro.
O cálculo (`server/src/permissions.ts`) aplica, em ordem: dono do espaço → cargos (+ `@everyone`) → `ADMINISTRATOR` →
sobrescrita de `@everyone` → sobrescritas dos cargos → sobrescrita do membro. Sem `VIEW_CHANNEL` o canal some.

`STREAM` (vídeo: câmera e tela) vem ligada no `@everyone`; uma sobrescrita de canal pode tirá-la de uma sala.

Exemplos na seed: `#avisos` (todos leem, só a Moderação escreve) e `#moderação` (invisível para quem não é da Moderação).

## Diagnóstico de conexão

Configurações, **Diagnóstico**, **Rodar diagnóstico** (leva uns 10 segundos) testa, em ordem: o app (versão e plataforma),
o servidor (5 pings pelo socket e 4 pedidos HTTP a `/health`), o microfone (abre com as suas configurações, mede o trecho
mais alto em 3 s e avisa se está mudo, baixo ou estourando), a rede das chamadas (junta os caminhos locais, de STUN e de
TURN, e diz se uma chamada direta é possível ou se só o TURN funcionaria), a transmissão de tela (se a placa de vídeo
codifica H.264, via `mediaCapabilities`) e, se você estiver numa chamada, a conexão com cada pessoa. Cada teste dá uma
frase, o que fazer e, em "Detalhes", os números. **Copiar diagnóstico** copia um texto para mandar a quem cuida do Coreto:
ele não leva endereços IP (só a contagem de caminhos), token, nomes nem mensagens.

O julgamento e o texto ficam em `shared/src/diagnostics.ts` (funções puras, com testes unitários); as medições no
navegador, em `client/src/lib/diagnostics.ts`; o servidor só responde `net:ping` e `net:ice` (os servidores STUN/TURN, sem
entrar numa sala de voz).

**Modo leve** (Configurações → Desempenho, `lightMode`, guardado no aparelho): para computador fraco. `activeVoicePrefs`
(`client/src/lib/settings.ts`) passa por cima das escolhas que pesam, sem apagá-las: troca o cancelamento de ruído com IA pelo
filtro do navegador, assiste às transmissões na versão leve, toca cada voz direto no elemento de áudio (`DirectVoice`; quem está
acima de 100% segue pelo Web Audio) e lê quem está falando do próprio pacote de áudio (`receiverLevel`). Quem transmite começa em
720p a 30 quadros, sem a própria prévia. Medido num Ryzen 7 7800X3D, em % de um núcleo, numa chamada de 5 pessoas falando: 32% →
23%; transmitindo pela malha P2P com um espectador e a janela à vista: 66% → 34%; assistindo a uma: 38% → 28%.

**Consumo do computador** (só no app de desktop, 0.7.7 em diante): para o "o jogo travou com o Coreto aberto". A cada 10 s o
app anota o processador e a memória do Coreto (separados por programa, tela, vídeo, som e rede), o processador e a memória
livre do computador, se a janela estava na frente, em segundo plano, minimizada ou na bandeja, e a situação da chamada
(quantas pessoas, tela, câmeras). Ficam guardadas só no computador as últimas 2 horas em chamada e 30 minutos fora dela. A
tela mostra a média por situação e o momento mais pesado; **Copiar consumo** copia o resumo, sem nomes nem mensagens. Não
mede a placa de vídeo nem os dois programas auxiliares (leitor de teclado e som da janela). A leitura crua sai de
`desktop/src/usage.js`; a conta e o texto, de `shared/src/usage-log.ts` (com testes); a gravação, de
`client/src/lib/usageLog.ts`.

## Voz

Um clique entra na sala; outro em "Sair da chamada" sai. O servidor guarda quem está em cada sala e só repassa a sinalização
(SDP e candidatos ICE) entre participantes da mesma sala. O áudio vai direto entre os navegadores (malha P2P).

Microfone e som desativados aparecem para todos ao lado do nome, na lista da sala. Quem está na chamada vê um anel
verde em quem está falando: cada navegador mede o volume do áudio que recebe (e do próprio microfone), sem passar
nada pelo servidor.

**Qualidade da conexão:** ao lado de cada pessoa da sua chamada aparecem três barrinhas (verde, amarela ou vermelha); passar o
mouse mostra o ping, a perda de pacotes e a oscilação. Também é medido no seu navegador, a cada 2 s, pelas estatísticas do
WebRTC (`shared/src/connection-quality.ts`): a perda e a oscilação vêm do áudio que chega daquela pessoa, nos últimos ~8 s, e o
ping do caminho entre vocês dois. Também mede quanto do áudio o navegador teve de "remendar" (`concealedSamples`: pacotes que faltaram
ou chegaram atrasados, o que se ouve como "pipoca"; fica "oscilando" a partir de 5% e "ruim" a partir de 15%) e mostra, na dica, quando a
conexão passa pelo servidor de retransmissão (TURN, mais longe e com mais atraso) em vez de ir direto. Passa a "oscilando" com ping de 200 ms, perda de 2% ou oscilação de 30 ms, e a "ruim" com 400
ms, 5% ou 60 ms. Na lista lateral só aparece quando não está boa. Para saber de quem é o problema: se só uma pessoa está
ruim, é dela (ou do caminho até ela); no seu próprio nome a barrinha só aparece com duas ou mais pessoas na chamada, e só fica
ruim quando metade ou mais delas está ruim para você, aí o problema provavelmente é a sua conexão. O bot de música não entra.

A malha funciona bem até umas 5 a 8 pessoas por sala, porque cada participante envia o áudio para todos os outros.
Para salas maiores, e para impor `SPEAK` no servidor, troque por um SFU (mediasoup, LiveKit ou Janus):
o protocolo de `voice:join` / `voice:signal` já isola essa troca em `server/src/realtime/voice.ts` e `client/src/lib/voice/`.

### Quadro de som

O botão **Quadro de som** (a onda, ao lado de Música na barra da chamada, e "Sons" no painel da chamada) abre os sons do
espaço: um clique toca o som para todo mundo na chamada. Qualquer pessoa do espaço acrescenta um (MP3, OGG, WAV, WebM ou
M4A, **até 10 MB e sem limite de duração**, com um nome e, se quiser, um emoji; até 24 por espaço) e remove os que enviou; quem gerencia os canais
remove qualquer um.

- **Cortar antes de enviar:** ao escolher o arquivo aparece a onda (`client/src/components/SoundTrimmer.tsx`), com um
  marcador em cada ponta, os campos de início e fim (`1:23.4` ou só segundos) e **Ouvir o trecho**, que toca só neste aparelho.
  Com as pontas paradas vai o arquivo original. Cortado, o navegador manda um WAV de 16 bits só com o trecho, a 48 kHz e com
  uma entrada e uma saída de 5 ms para o corte não estalar (`shared/src/trim.ts`). Por ser sem compressão, um corte vai até uns
  54 s em estéreo (109 s em mono) para caber nos 10 MB. Para cortar, o arquivo pode ter até 50 MB e 15 minutos.
- **Como a chamada ouve:** o site baixa o áudio e o toca **dentro do seu microfone** (`MicPipeline.playClip`): o som entra na
  mesma saída que vai para a chamada, então todo mundo o ouve como se viesse de você (o anel de "falando" acende), sem o
  servidor misturar nada. Quem toca sempre ouve o próprio som também (com caixa de som, o microfone pode repeti-lo).
  O volume do quadro fica só no seu computador.
- **Volume por som:** o ícone de alto-falante de cada som abre um controle de 10% a 200% (acima de 100% é ganho), com um botão para
  ouvir o som já com o volume escolhido. Vale para o clique e para o atalho (volume do quadro × volume do som), aparece no som
  quando difere de 100% e fica só no seu aparelho (`soundVolumes` em `client/src/lib/settings.ts`); sai junto com o som removido.
- **Atalho por som:** passando o mouse num som aparece o ícone de teclado; clique, aperte a tecla (ou as teclas juntas, até 4) e o atalho fica no som (se a combinação já era de outro atalho, ela passa para este sem perguntar, e um aviso diz de quem saiu). Apertá-lo numa chamada toca o som sem abrir o quadro (com o Coreto em foco, uma tecla sem Ctrl/Alt/Win não dispara enquanto você digita). Cada atalho é só do seu aparelho (`soundKeybinds` em `client/src/lib/settings.ts`, pelo id do som) e cada combinação é de um só: ao dar a um som a que era de mutar, de ensurdecer, de parar ou de outro som, o antigo fica sem (`assignKeybind` em `shared/src/keybinds.ts`). O componente `Shortcuts` (`client/src/components/VoiceEffects.tsx`) trata mutar, ensurdecer e os sons do mesmo jeito; os sons de espaços já carregados valem (o do espaço na tela é carregado sozinho). **No app de desktop** (a partir da 0.7.3) cada som com atalho vira uma ação `snd0`, `snd1`... (até 48) no leitor de teclado nativo, então vale também em jogos em tela cheia; nas versões anteriores vale só com o Coreto em foco.
- **Mutado também toca:** com o microfone mutado, o som sai só durante o som: a saída abre e o microfone em si fica sem volume,
  então ninguém ouve você falar (conferido com um microfone ruidoso: os outros ouviram só o som). Com o som da chamada
  desativado (ensurdecido), não toca.
- **Servidor:** os sons ficam na tabela `SoundClip` e o áudio na pasta dos anexos (`UPLOAD_DIR`, contando na cota
  `UPLOAD_QUOTA_MB`). `POST /sounds` recebe o áudio, que é reconhecido pelo conteúdo (`shared/src/sounds.ts`: nunca pela extensão)
  e servido só como áudio, com `nosniff` e `sandbox`; `GET /sounds/<id>`. Eventos: `sounds:list`, `sound:remove` e
  `sounds:updated`. Não há limite de duração, só de tamanho (`MAX_SOUND_BYTES`, 10 MB); o site decodifica o áudio antes de enviar para ver se é áudio de verdade, e
  guarda os já tocados em memória até 200 MB decodificados. O botão **Parar** corta um som longo.

### Câmera e visão da chamada

Como no Discord, a barra de voz tem os botões **Câmera** e **Tela** lado a lado. Clicar no canal de voz (para entrar,
ou de novo depois de entrar) abre a **visão da chamada** no painel central. Ela mostra um quadro por pessoa: a câmera
de quem ligou, ou o avatar, com o anel verde de quem está falando. Também traz um cartão para cada tela ao vivo, com
**Assistir**, e controles de câmera, tela, microfone e sair. Sua câmera aparece espelhada para você e normal para os
outros.

A câmera vai para todos da chamada em 640×360 (até 600 kbit/s por pessoa), para caber na malha. O servidor só guarda
`video` de cada participante (`voice:video`). Câmera e tela viajam em fluxos fixos; ao abrir cada conexão, os dois lados
anunciam os ids deles (sinal `media`), e é assim que quem recebe sabe qual vídeo é qual. Ligar a câmera usa a mesma
permissão `STREAM` da tela, como a permissão "Vídeo" do Discord.

### Compartilhamento de tela

Funciona como o "Go Live" do Discord. Dentro de uma sala de voz, **Compartilhar tela** abre uma escolha só de
qualidade (720p, 1080p ou 2K) e a opção de incluir o som. Depois disso, o próprio navegador pergunta qual tela,
janela ou aba compartilhar. Quem transmite ganha o selo **AO VIVO** na lista da sala, com o nome do que está sendo compartilhado ("Tela 1", o
título da janela; no app de desktop a partir da 0.5.1) embaixo do nome. Passar o mouse (ou focar) sobre a pessoa abre
uma **prévia**: uma miniatura da tela, o que é, e quantos assistem, sem precisar assistir. A miniatura (JPEG de até
320×180) é tirada por quem transmite a cada ~8 s e enviada ao servidor (`stream:preview`), que guarda só a mais
recente, na memória, e a entrega sob demanda (`stream:preview:get`) a quem pode entrar no canal; ela nunca vai na lista
da sala. Os outros clicam no nome para
assistir, o que também os coloca na chamada se ainda não estiverem nela. A transmissão abre no painel central com
quantas pessoas estão assistindo (e quem, ao passar o mouse), volume do som da tela e tela cheia. Quem transmite vê uma
prévia sem som e o contador "N assistindo" na barra de voz. Parar pelo botão do Coreto, pelo aviso do navegador ou
saindo da chamada mostra "A transmissão terminou" para quem assistia.

**Desenhar na transmissão.** O lápis deixa quem assiste (e quem transmite, na própria prévia) riscar por cima da imagem, com a cor
do seu avatar e o nome na ponta do traço (`DrawingLayer.tsx`, regras em `shared/src/stream-drawing.ts`). O servidor só repassa
os traços (`stream:draw` → `stream:drawing`) a quem está com aquela transmissão aberta, sem guardar: eles somem 5 s depois do último
ponto, e quem chega depois não os vê. O lápis riscado esconde os desenhos daquela transmissão só para a pessoa
(`settings.hiddenDrawings`, no aparelho). Os desenhos não aparecem por cima do jogo de quem transmite nem na janelinha flutuante.

**Janelinha flutuante.** Quem assiste pode soltar o vídeo numa janelinha por cima dos outros programas (picture-in-picture do
navegador, `useFloatingVideo` em `StreamStage.tsx`; vale também no app de desktop). Uma por vez; fecha sozinha quando a
transmissão acaba ou deixa de ser assistida. O som continua no Coreto, com o volume de lá. Onde o navegador não tem a função, o
botão não aparece. Por cima de um jogo em tela cheia exclusiva, o Windows pode não mostrá-la.

**Várias transmissões ao mesmo tempo.** Dá para assistir a até 4 (`MAX_WATCHED_STREAMS`) de uma vez: cada clique num nome abre mais uma no painel, e `watching` na lista da sala é uma lista. Com mais de uma aberta, uma fica **em destaque** (grande, com o som) e as outras viram miniaturas ao lado; o botão de ampliar numa miniatura troca quem é a grande, e o seletor do topo muda para a **grade**, com todas do mesmo tamanho. Cada tela tem seu próprio botão de tela cheia e de fechar (`stream:unwatch` com `userId` para só a escolhida). Só a que está em destaque toca som, e o ícone de alto-falante de cada uma liga ou desliga o dela. As telas ficam sempre no mesmo lugar do documento e só mudam de posição na grade (CSS), então trocar o destaque não reinicia os vídeos.

**Trocar a janela ou tela durante a transmissão:** o botão de trocar (dois quadradinhos, no palco da própria tela, na
faixa da chamada e no rodapé da visão da chamada) abre o seletor do navegador de novo (`VoiceManager.switchScreen`).
A nova captura entra no lugar da antiga: na malha P2P cada espectador recebe a faixa nova por `replaceTrack` (sem
renegociar) e, pelo servidor de mídia, `SfuSession.replaceScreen` troca a faixa na mesma publicação, então quem assiste
não vê a transmissão acabar nem recomeçar. O som e a miniatura da prévia acompanham a janela nova, o nome na lista da sala
é atualizado (`stream:start` de novo) e, se o seletor for cancelado, nada muda.

**A qualidade se escolhe ao começar:** com a transmissão no ar só se troca a janela ou a tela (botão acima); não há mais
"Configurações da transmissão". Para mudar resolução, quadros ou quem codifica, pare e comece de novo (a última escolha
já vem marcada no diálogo).

O vídeo só vai para quem escolheu assistir, o que economiza a banda de quem transmite. O servidor só guarda
`streaming` e `watching` de cada participante (`stream:start`, `stream:stop`, `stream:watch`, `stream:unwatch`) e quem
transmite lê essa lista. Cada pessoa que assiste ganha um transceptor de vídeo na conexão direta (uma renegociação na
primeira vez); depois, parar e voltar a assistir só troca a faixa (`replaceTrack`), sem renegociar. Como qualquer lado
pode renegociar, `client/src/lib/voice/manager.ts` usa o padrão "perfect negotiation" do WebRTC para resolver ofertas
simultâneas. A permissão `STREAM` controla quem pode transmitir; o `@everyone` a tem por padrão.

**Conexão que cai.** Numa troca de Wi-Fi para 4G a conexão com cada pessoa passa por `disconnected` e só depois, às
vezes muitos segundos depois, vira `failed`. `shared/src/ice-recovery.ts` (`IceRecovery`, usada pelo navegador e pelo bot
de música) reinicia o ICE (`restartIce`) se a conexão continua `disconnected` depois de 4 s e, se vira `failed`, tenta
de novo com esperas de 0, 2, 5, 10 e 20 s antes de desistir; voltar a `connected` zera a conta. Os pedidos da chamada
ao servidor (`voice:join`, `sfu:token`, `stream:start`, `stream:watch`...) têm prazo de resposta, para a tela não
ficar em "conectando" se a rede travar no meio; se `voice:join` estoura o prazo, o cliente avisa `voice:leave` para
não deixar um fantasma na sala.

**Queda curta do Socket.IO.** As conexões de voz (WebRTC) não passam pelo servidor, então derrubar só o socket não
precisa derrubar a chamada. Quando o `disconnect` vem de rede (`transport close`, `transport error`, `ping timeout`), o
servidor não encerra a sessão de voz: a deixa "solta" por `VOICE_GRACE_MS` (20 s), guardando os sinais que os outros
mandam para ela. O cliente (`VoiceManager.hold()`) mantém as conexões e, ao reconectar, pede `voice:resume`: o servidor
religa a sessão ao novo socket, entrega os sinais guardados e a lista da sala segue sem ninguém "sair". Se o prazo passa
(15 s no cliente, `HOLD_CALL_MS`) ou o servidor recusa (reiniciou, sessão acabou), vale o caminho de antes: desmonta e
entra de novo (`voice:join`). Saídas de propósito (`client namespace disconnect`) e o `pagehide` de quem fecha a aba
(`voice:leave`) continuam tirando a pessoa da sala na hora. A transmissão de tela, por ir pelo LiveKit, não depende do
socket e segue no ar.

**Atualização do site no meio da chamada.** Publicar uma versão reinicia o servidor (que esquece as chamadas) e também faz a
página recarregar. Para a pessoa não cair duas vezes, ao reconectar o cliente confere primeiro se há versão nova
(`checkForUpdate`, em `client/src/state/realtime/socket-events.ts`, até 5 s): se há, recarrega sem entrar na chamada, e quem
entra é a página nova. Com texto escrito e não enviado, volta para a chamada na hora e só recarrega depois.

**Servidor de mídia que cai de vez.** Se o LiveKit reinicia (ou a conexão com ele acaba e a reconexão do próprio cliente
desiste, em ~30 s), `VoiceManager.sfuClosed` põe a tela na malha P2P e `shared/src/retry-loop.ts` (`RetryLoop`) tenta
voltar com esperas de 2, 5, 10, 20, 40 e 60 s, só enquanto há tela sua no ar ou alguém assistindo: cada tentativa pede
um `sfu:token` novo, reentra na sala, reassina as telas assistidas e republica a sua (`recoverSfu`). Depois das tentativas
desiste; começar a transmitir ou a assistir de novo ainda tenta entrar uma vez. A sala do LiveKit é criada com
`stopLocalTrackOnUnpublish: false`: sem isso, quando o LiveKit desiste da conexão ele PÁRA as faixas locais, que são a
captura da tela, e a transmissão morria junto (nem a malha P2P teria o que mandar).

**Simulcast da tela no servidor de mídia.** Pelo LiveKit a tela sai em até três camadas (rid `q`, `h`, `f`): a de cima é
a qualidade escolhida (a mesma de antes) e as de baixo têm metade e um quarto do tamanho, com um quarto e um dezesseis
avos dos bits. `screenSfuPlan` (`shared/src/stream-quality.ts`, testado) decide: a imagem da camada de cima abaixo de
540p não ganha camadas extras, de 540p a 719p ganha uma e de 720p para cima, duas. Como as camadas extras também gastam
upload, a de cima cede o que for preciso para a soma delas caber nos 70% do upload (se o upload sobra, segue o teto de
sempre). O LiveKit entrega a cada espectador a camada que a internet dele aguenta, sozinho; a sala usa `dynacast`: se
ninguém precisa das camadas de cima (todos os espectadores estão na de baixo), quem transmite pára de codificá-las.
Medido (RTX 5070, Electron 44, `SfuSession` real contra um LiveKit local): as três camadas saem pela placa de vídeo
(NVENC), o espectador na camada de cima recebe 1080p60 e, forçado na de baixo, recebe 320×180 a
~30 fps com ~570 kbps, com as de cima em pausa. No painel de estatísticas de quem transmite a linha "camadas: 1080p ·
540p · 270p" mostra os tamanhos que estão saindo (e quantas estão em pausa). Trocar de janela segue na mesma publicação
(`SfuSession.replaceScreen`) enquanto as camadas publicadas ainda servem; só republica se a janela nova pede mais camadas.
Pela malha P2P (e no servidor de mídia fora do ar) nada muda: uma camada só. O e2e "a tela sai em mais de um tamanho"
precisa de `E2E_LIVEKIT_URL` (README, "Testes do site").

**Resolução adaptável.** O tamanho da imagem sai de uma conta que parte do upload escolhido (5, 10, 20 ou 50 Mbps), mas a
internet de verdade muda. A cada 3 s a transmissão de tela (malha P2P ou servidor de mídia) lê as estatísticas do emissor
(`VoiceManager.adaptScreen`, leitura "quieta": não mexe nas amostras de taxa do painel) e o `UploadGovernor`
(`shared/src/adaptive-upload.ts`, testado) ajusta o upload que as contas usam: **duas leituras ruins seguidas** (o navegador
diz que a internet limita, ou perda acima de 5%) o levam ao que a estimativa de rede comporta (× 1,2, porque a transmissão usa
70% do upload), com piso de 1 Mbps; **sete leituras boas seguidas** (~20 s) sobem 25% de uma vez, até o escolhido, e se subir
fez o problema voltar a espera dobra (até ~2,8 min). Nunca passa do escolhido. Os primeiros 15 s e os primeiros segundos
depois de mudar de caminho são ignorados (a estimativa do WebRTC começa baixa e sobe), e o aviso "internet limitada" sozinho
não reduz de novo enquanto o upload das contas já cabe na estimativa (o navegador demora a soltá-lo). Com camadas extras
(simulcast) publicadas, `clampTopScale` impede a camada de cima de encolher até ficar do tamanho da maior delas; passando disso
quem aperta é o próprio navegador, que pausa a camada de cima. O painel de estatísticas mostra "resolução automática: …" quando
o upload está reduzido. Não há botão para desligar: o escolhido é o teto. O e2e "se a internet de quem transmite não dá
conta" fala pelas estatísticas (finge `qualityLimitationReason: 'bandwidth'` e 3 Mbps de estimativa, porque o Playwright não
limita UDP).

**Qualidade com vários espectadores.** Na malha P2P cada espectador recebe uma cópia do vídeo, e o computador de quem
transmite codifica uma vez por espectador. Para a imagem não ficar borrada quando a internet aperta:

- **Prioridade** (Nitidez ou Fluidez): Nitidez usa `contentHint = 'text'`, que mantém a resolução e deixa os quadros
  caírem; Fluidez usa `'motion'`, que faz o contrário. Toda transmissão começa em Fluidez (ver "Qualidade ao começar", abaixo); Nitidez fica para quem muda nas configurações.
- **Upload da sua internet** (5, 10, 20 ou 50 Mbps): 70% dele é dividido entre quem assiste, e o limite de cada
  espectador cai com o número de pessoas. Se o bitrate não dá para a resolução, a imagem é reduzida
  (`scaleResolutionDownBy`) em vez de ficar cheia de blocos. As contas ficam em `shared/src/stream-quality.ts`, com testes.
- **Estatísticas** (botão com o ícone de atividade no cabeçalho da transmissão): resolução, quadros por segundo, bitrate,
  codec, perda de pacotes e latência, lidos de `getStats()`. Para quem transmite mostra também o que está limitando a
  qualidade (seu computador ou sua internet).
- **Qualidade ao começar**: o diálogo de compartilhar tem a **resolução** (**720p, 1080p (padrão), 2K ou Original**,
  esta marcada como recomendada: a imagem sai do tamanho da tela, sem reduzir; `LAUNCH_RESOLUTIONS`), os **quadros por
  segundo** (15, 30, o padrão, ou 60) e **quem codifica** (**Placa de vídeo** = H.264, padrão onde o navegador suporta, ou
  **Processador** = VP8; `ENCODERS`), mais o som. A última escolha fica lembrada no navegador (os quadros só se lembram
  quando a pessoa os escolhe; senão vale o padrão, ver abaixo). O resto sai no melhor
  (`bestScreenQuality(altura, codificador)`: Fluidez e 20 Mbps de upload). Para a "Original", a sonda da placa de vídeo
  usa o tamanho real da tela (`nativeScreenSize`).
  A placa de vídeo é de fato usada assim: (1) antes de começar, `probeHardwareH264` (`client/src/lib/encoder.ts`) pergunta
  ao WebCodecs (`VideoEncoder.isConfigSupported` com `hardwareAcceleration: 'prefer-hardware'`) se ela codifica H.264
  naquela resolução, a 60 e a 30 fps, e o diálogo diz o resultado. Não se usa `mediaCapabilities.encodingInfo`
  (`powerEfficient` dá "não" mesmo com a placa codificando) nem `encoderImplementation` (só aparece com uma captura ativa).
  Medido no Electron 44 com uma RTX: a placa vai até 1080p a 60 fps e, em 2K, só a 30; a 60 o Chromium usa o processador.
  A transmissão começa a **30 fps** (gasta menos do computador e da internet; 60 é escolha de quem
  transmite), e, se ela escolher 60 numa resolução que a placa só codifica a 30, o diálogo avisa; (2) pelo servidor de mídia a publicação pede H.264 e
  põe os perfis da placa na frente (`preferHardwareH264`); na malha P2P o mesmo vale pela ordem dos codecs do
  transceiver (`codecOrderFor`); (3) com a transmissão no ar, se o navegador mesmo assim codificar no processador,
  as estatísticas avisam (`gpu-not-used`). A captura pede largura e altura juntas, numa
  caixa 16:9 (`screenCaptureConstraints`, em `shared/src/stream-quality.ts`): só com a altura, o Chromium de um amigo
  escolheu a largura sozinho e o 1080p chegou em 1080×608, enquanto "Original" (sem limite) chegou em 1920×1080. Uma tela
  mais larga (21:9) cabe na caixa e sai um pouco menor, sem distorcer. O Chromium nunca amplia a
  captura: no 2K, uma tela de 1080p sai em 1080p. O teto de bitrate do 2K é o mais alto (9 Mb/s a 30 fps pelo servidor de
  mídia, 13,5 a 60; 6 e 9 na malha P2P). Jogo rápido troca a imagem inteira a cada quadro, e a prioridade Nitidez (que
  trata a imagem como texto) deixa os quadros caírem: parece travar, por isso o padrão é Fluidez.
- **Banda inicial alta na malha P2P** (`shared/src/video-sdp.ts`): o WebRTC começa a estimar a banda em ~300 kbps e a imagem
  subia em degraus (320 → 480 → 640 → 960 → 1280 de largura) por ~18 s, borrada. Enquanto a tela sai pela malha, o SDP de
  vídeo leva `x-google-start-bitrate` com 60% do bitrate-alvo de cada espectador (piso de 500 e teto de 2500 kbps, então
  nunca passa de 60% do upload informado), tanto no que a pessoa envia quanto no que recebe (`VoiceManager.withVideoStart`:
  quem transmite lê o valor da descrição que recebe). Medido no teste do site (localhost, Edge): a imagem chegava aos 1280
  em 18,3 s nas três rodadas e agora chega em 0,23 s. Se a rede não aguenta, a estimativa cai em poucos segundos. NÃO medido
  numa internet limitada de verdade. Pelo servidor de mídia nada muda (ele tem a própria estimativa).
- **Teto de bitrate maior pelo servidor de mídia** (`maxBitrate(…, 'sfu')`): sai uma cópia só, então o upload não se
  divide e 1080p a 60 fps pode usar até ~9,75 Mb/s (sempre limitado a 70% do upload informado). Na malha P2P os tetos
  seguem os de antes. Na prioridade Fluidez a imagem encolhe antes de virar blocos (`MOTION_FACTOR`: movimento pede 40%
  mais bits por pixel que texto). Quem assiste precisa de download à altura, pois não há versão menor do vídeo.
- **Diagnóstico em palavras** (`diagnoseStream`, em `shared/src/stream-quality.ts`, com testes): o painel de estatísticas
  mostra o teto pedido, quanto a rede estima que comporta (`availableOutgoingBitrate`) e, para quem assiste, quantas
  vezes a imagem travou nos últimos 30 s (`freezeCount`), e explica a causa provável: computador, internet de envio,
  caminho até o servidor, perda de pacotes com ida e volta longa (cada retransmissão demora) ou poucos quadros na origem.
  Quem transmite também vê "captura N fps (pedido: 60)", lido do `media-source` do emissor (`framesPerSecond`, antes do
  codificador): captura baixa = limite do jogo ou da placa; captura alta e quadros enviados baixos = limite do envio.
  Captura 0 (tela sem movimento) não dispara aviso; captura baixa dispara um aviso que já admite "tela quase parada".

Para transmitir bem para muita gente de uma vez, o caminho é um servidor de mídia (SFU): quem transmite envia uma cópia só.

### TURN

Na mesma rede, ou com NATs simples, o STUN basta. Atrás de NAT simétrico, 4G ou firewall corporativo, o áudio só passa
por um servidor TURN. Com o [coturn](https://github.com/coturn/coturn) em modo `use-auth-secret`, o Coreto gera para
cada pessoa uma credencial temporária (o padrão "TURN REST API"), e o segredo nunca chega ao navegador:

```
# turnserver.conf
use-auth-secret
static-auth-secret=um-segredo-longo
realm=turn.exemplo.com
```

```
# server/.env
TURN_URLS="turn:turn.exemplo.com:3478,turns:turn.exemplo.com:5349"
TURN_SECRET="um-segredo-longo"
```

Para conferir se o TURN funciona, defina também `ICE_TRANSPORT_POLICY="relay"`: todo o áudio passa a ir pelo TURN, e
se a chamada ficar muda o problema está nele (porta, segredo ou realm). Servidores fixos continuam aceitos em
`ICE_SERVERS` (JSON). Veja `server/.env.example`.

### Bot de música (Coreto Música)

Um robô que entra na sua sala de voz e toca links do **YouTube** ou do **Spotify**, ou o que você digitar. Os
comandos são mensagens de chat comuns; o robô responde no mesmo canal. Entre num canal de voz e escreva:

| Comando | O que faz |
|---|---|
| `/play <link ou nome da música>` (`/tocar`, `/p`) | toca agora ou entra na fila |
| `/playnext <link ou nome>` (`/tocarseguir`, `/pn`) | põe na frente da fila, para tocar logo depois da atual |
| `/skip` (`/pular`, `/voteskip`) · `/pause` · `/resume` | pula (ver "Votação para pular"), pausa e continua |
| `/seek <ponto>` (`/avancar`) | vai para um ponto da música: `/seek 1:30`, `/seek +30` (avança), `/seek -15` (volta) |
| `/repeat` (`/repetir`, `/loop`) | repete a música ou a fila: `/repeat musica`, `/repeat fila`, `/repeat off`; sem nada, passa para o modo seguinte |
| `/queue` (`/fila`) · `/now` · `/clear` | mostra a fila, o que toca, esvazia a fila |
| `/shuffle` (`/embaralhar`) | embaralha as músicas da fila (a que toca não muda) |
| `/volume <0 a 150>` | volume do robô para todos (100 é o normal) |
| `/stop` (`/parar`) · `/help` | para tudo e sai da chamada; lista os comandos |

**Painel da sala.** Quem prefere botões a comandos usa o botão **Música** da faixa da chamada (ou o do rodapé da visão
da chamada): o painel mostra o que está tocando (com barra de progresso), a fila (com os botões de tirar cada música, de
fazê-la **tocar a seguir**, de **embaralhar** e de limpar), pausa, pula, para, ajusta o volume do robô e tem um campo para colar um link ou digitar o nome da música (**Adicionar** põe no fim da fila, **Tocar a seguir** na frente). Na
faixa da chamada aparece também uma minifaixa com a música e os botões de pausar e pular. Os pedidos do painel não
escrevem no chat. Por baixo, o servidor manda `music:state` a todos da sala a cada mudança (e a quem entra depois), e o
painel pede com `music:play` e controla com `music:control`, com as mesmas regras do chat.

**Repetir, ir a um ponto e votar para pular.** *Repetir a música* abre a mesma de novo quando ela acaba (só se ela chegou a
tocar: uma música que falha não fica em laço); *repetir a fila* põe no fim da fila a música que acabou ou foi pulada. *Ir a um ponto*
abre o áudio de novo a partir dali (`open(track, startSeconds)`: o ffmpeg descarta o que vem antes do ponto, `-ss` depois da
entrada, porque a entrada é um pipe), então só funciona quando a duração é conhecida; no painel, é um clique na barra de
progresso (ou as setas, com o foco nela) e os botões de voltar e avançar 10 segundos. **Votação para pular:** com até duas pessoas na sala,
pular é direto; com mais, precisa da metade da sala mais um (`skipStatus`, em `server/src/music/bot.ts`), os votos valem só para a música de
agora e só contam quem ainda está na sala, e quem pediu a música pula direto. `music:state` leva `repeat`, `skipVoters` e `skipNeeded`.

**Estéreo.** A música toca em estéreo, em Opus a até 128 kbps. O Opus do WebRTC só usa estéreo se quem recebe pedir (`stereo=1` no SDP), então o site ajusta o SDP da conexão com o robô (`shared/src/opus-sdp.ts`); com as pessoas a voz continua mono. Um navegador que não pedisse estéreo ouviria a música em mono, sem quebrar.

Só quem está num canal de voz usa os comandos, e só quem está na sala do robô controla (pular, pausar...). Ele toca
numa sala por vez. Sem ninguém na sala por 1 minuto, ou com a fila vazia por 2 minutos (`MUSIC_IDLE_SECONDS`), ele sai.
Na lista da sala ele aparece com o que está tocando embaixo do nome, e o botão direito nele ajusta o volume só para você,
como com qualquer pessoa.

**Reinício do servidor.** Numa atualização a música não se perde: o que toca, o ponto e a fila ficam na tabela `MusicSnapshot`
(uma linha só), gravada a cada mudança, a cada 10 s e ao desligar. Quando a primeira pessoa volta para a mesma sala, em até 5
minutos, o robô entra e continua de onde parou, com o mesmo volume e a mesma repetição. `/stop` e a saída por sala vazia
apagam o que estava guardado. Uma música sem duração conhecida recomeça do início.

**Como funciona.** A chamada é ponto a ponto, então o robô é um participante de verdade: o servidor mantém uma conexão
WebRTC (`@roamhq/wrtc`) com cada pessoa da sala, negociada pelos mesmos sinais e pela mesma regra de colisão do navegador
(`server/src/music/bot-voice.ts`). O áudio sai do `yt-dlp` pelo `ffmpeg` (PCM de 48 kHz, estéreo) e um relógio de 10 ms
(`pacer.ts`) o entrega no ritmo certo; o download espera quando já há áudio de sobra. Os links são lidos em `links.ts`:
só ids validados e buscas chegam ao `yt-dlp` (nunca o texto digitado), então outros sites e `file://` são recusados.
O Spotify não entrega áudio (é protegido): o robô lê só o nome, o artista e a duração da página pública de
incorporação (sem chave de API; músicas, álbuns e playlists de até 25 faixas por pedido) e procura a mesma música no
YouTube. Se o Spotify mudar a página, o robô avisa que não conseguiu ler o link.

**Instalação.** A imagem Docker já traz `ffmpeg`, `yt-dlp` (binário oficial, versão e soma de verificação fixas no
`Dockerfile`) e o WebRTC nativo. Fora do Docker, instale `ffmpeg` e `yt-dlp` no PATH (ou aponte `FFMPEG_PATH` e
`YTDLP_PATH`); sem eles, ou sem o WebRTC nativo, o Coreto sobe normalmente e só o robô fica desligado, com o motivo no
log. O áudio do robô atravessa a rede como o de qualquer pessoa, então a chamada precisa funcionar (veja **TURN**).

| Variável | Padrão |
|---|---|
| `MUSIC_ENABLED` | `true`; `false` desliga o robô |
| `YTDLP_PATH`, `FFMPEG_PATH` | `yt-dlp` e `ffmpeg` no PATH |
| `YTDLP_COOKIES_FILE` | nenhum. Arquivo `cookies.txt` de uma conta do YouTube (veja abaixo) |
| `YTDLP_JS_RUNTIMES` | `node`. Runtime que o `yt-dlp` usa para decifrar o YouTube |
| `YTDLP_EXTRA_ARGS` | nenhum. Argumentos extras para o `yt-dlp`, separados por espaço (ex.: `--proxy socks5://host:1080`) |
| `MUSIC_MAX_QUEUE` / `MUSIC_MAX_PLAYLIST` / `MUSIC_MAX_MINUTES` | `50` músicas / `25` por pedido / `180` minutos |
| `MUSIC_IDLE_SECONDS` | `120` |

**Avisos importantes.**

- **O YouTube costuma bloquear IPs de servidor** ("confirme que você não é um robô"). Quando isso acontece o robô
  responde com o motivo. A saída é dar cookies de uma conta do YouTube ao `yt-dlp`:
  1. Use uma conta Google **secundária** (o YouTube pode restringi-la por ser usada de um servidor).
  2. Numa **janela anônima**, entre nessa conta no YouTube, abra `https://www.youtube.com/robots.txt` na mesma aba,
     exporte os cookies de `youtube.com` no formato Netscape (extensão como "Get cookies.txt LOCALLY") e feche a janela
     anônima. Assim o YouTube não troca os cookies depois e o arquivo dura mais.
  3. No Dokploy, na aplicação: **Advanced → Mounts → File Mount**, cole o conteúdo do `cookies.txt` e escolha o
     caminho de montagem (por exemplo `/app/cookies.txt`).
  4. Em **Environment**, defina `YTDLP_COOKIES_FILE=/app/cookies.txt` e faça o deploy de novo.

  Antes de montar, confira o arquivo no seu PC (nunca mostra valores de cookie):
  `npm run check-cookies -w server -- "C:\caminho\cookies.txt" --limpar "C:\caminho\cookies-limpo.txt" --testar`.
  Ele checa o formato e a sessão, grava (`--limpar`) uma cópia só com YouTube e Google, sem os cookies de outros sites, e
  confirma com o YouTube (`--testar`, precisa do `yt-dlp` no PATH ou `--yt-dlp "C:\caminho\yt-dlp.exe"`) que a conta
  realmente entra. Monte no servidor a cópia limpa.

  O arquivo é um segredo (quem o tem entra na conta): nunca o publique nem o ponha no repositório. O servidor trabalha
  numa cópia dele na pasta temporária, porque o `yt-dlp` regrava o arquivo e a montagem pode ser somente leitura. Se o
  robô disser que o YouTube "recusou os cookies", exporte de novo. Outra saída, sem conta: `YTDLP_EXTRA_ARGS` com um
  proxy residencial (`--proxy socks5://...`).
- Baixar áudio do YouTube viola os termos de uso dele (bots como Rythm e Groovy foram fechados por isso no Discord). Em
  um servidor pequeno de amigos o risco é baixo, mas é seu.
- O `yt-dlp` precisa acompanhar o YouTube: se de repente nada tocar, atualize a versão no `Dockerfile` (`YTDLP_VERSION`
  e as duas somas, do arquivo `SHA2-256SUMS` da release).
- Pausar por muito tempo pode derrubar a música: o link do YouTube expira e o download espera parado.

## Limitações do protótipo

- Login fraco de propósito: nome + PIN de 4 dígitos, sessões que nunca expiram e sem botão de sair.
- Não há como trocar o ícone do espaço, transferir a posse, reordenar canais, criar categorias, nem criar ou atribuir
  cargos pela interface.
- Todo espaço é público: quem conecta vira membro de todos, inclusive dos criados por outras pessoas.
- Mensagens diretas só entre duas pessoas (sem grupos) e sem lista para buscar usuários: comece pela lista de membros.
- Mensagens não lidas são contadas por canal e por conversa direta e ficam guardadas no servidor (veja "Mensagens não
  lidas"); sobrevivem a recarregar a página e a reiniciar o servidor.
- Anexos de até 50 MB, sem limite de tamanho total por pessoa (só a cota de espaço total e 12 envios ao mesmo tempo), apagados 20 dias depois do envio e guardados no disco do servidor (para
  várias instâncias, troque por um armazenamento de objetos como S3). Não há como retomar um envio interrompido, nem
  tocar vídeo ou áudio direto na conversa: o arquivo é baixado.
- O anel de quem está falando só aparece para quem está na mesma chamada.
- Na malha P2P, cada câmera vai para todos da chamada e cada tela vai para cada pessoa que assiste. Com vídeo, a
  chamada aguenta umas 4 ou 5 pessoas, conforme a internet de cada uma. Cada pessoa assiste a até 4 transmissões ao mesmo tempo.
- A busca compara trechos de palavras (sem português "inteligente": "correr" não encontra "corri"). Com milhões de
  mensagens, troque por busca de texto completo (`tsvector`) ou um serviço de busca.

## Licença

[MIT](LICENSE)
