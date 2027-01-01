# AGENTS.md

## Antes de commitar: rode exatamente o que o CI roda

Para evitar CI vermelho, valide localmente **todos** os comandos do workflow
`.github/workflows/ci.yml` antes de push. O CI roda `cargo fmt --all`,
`cargo clippy --all-targets --all-features -- -D warnings` e `cargo test
--all-features` em `ubuntu-latest` e `windows-latest`, mais a suíte e2e de
Bun.

### 1. Formatação (estrito)
```powershell
cargo fmt --all -- --check
```
Se falhar, rode `cargo fmt --all` e confira o diff antes de commitar.

### 2. Lint (estrito: `-D warnings` + pedantic + nursery)
```powershell
cargo clippy --all-targets --all-features -- -D warnings
```
Não commite com warnings. `--all-features` importa: testa com todas as features.

### 3. Testes unitários
```powershell
cargo test --all-features
```

### 4. Suíte e2e (mock determinístico)
```powershell
# na pasta e2e/
cargo build --manifest-path ../Cargo.toml
bun install
bun test mock.test.ts forward.test.ts cache.test.ts install.test.ts background.test.ts
```
O e2e usa o binário debug; o `cargo build` acima garante que ele existe.

Ao mexer no mod, rode também (precisa do `claude` no PATH; não sai da máquina):
```powershell
claude plugin test claude-mod    # na raiz
bun test routing-mod.test.ts menu-mod.test.ts claude-mod.test.ts context-mod.test.ts selection-mod.test.ts    # em e2e/
```

### 5. cargo-audit
`cargo-audit` (job `cargo-audit`) exige rede e instalação do
`rustsec/audit-check`; rode `cargo audit` se tiver disponível, mas não é
bloqueante localmente.

### 6. Cache funcionando (obrigatório antes de qualquer release)
Nunca publique versão (tag, `chore: release`, bump do plugin) sem confirmar
que o prompt cache está sendo reaproveitado numa sessão **real** do Claude Code.
O `cache-check` usa um prefixo sintético e não pega regressões causadas pelo
formato real das requisições (ex.: v0.27.x reinjetava o bloco de identidade na
frente do billing header e errava o cache em todo turno).

```powershell
cargo run -- stop
cargo run -- launch claude      # e também --no-forward, se o modo mudou
# faça 3+ turnos na mesma sessão, depois:
cargo run -- logs
```
Do 2º turno em diante, as linhas `request usage` devem ter `cache_read=Some(N)`
com N > 0 e nenhum `StablePrefixChanged` nem `thread_fingerprint_mismatch`.
Atalho automatizado (API real, gasta cota): `cd e2e; bun run test:cache`.
Ele cobre um modelo Claude e um ChatGPT (via id do Code Mode); troque a lista
com `LOCAL_PROXY_LIVE_MODELS` (separada por vírgula). Cada modelo roda pelos
dois caminhos, `forward` (`launch`) e `mod` (um `claude` comum com o roteamento
ligado, num config temporário); `LOCAL_PROXY_LIVE_VIA=mod` roda só um. O
`routing-mod.test.ts` roda o caminho `mod` desse mesmo arquivo contra o mock.
Se falhar, não lance a versão. O `e2e/cache.test.ts` (no CI) cobre a forma
conhecida da requisição; a sessão real cobre o que mudou no cliente.

### 7. Versão do proxy fixada no mod
`REQUIRED_PROXY`, em `claude-mod/hooks/register.tsx`, é a versão mínima que o
mod aceita e também a tag que o botão "Install proxy" baixa (`v` + versão).

- Aumente-a quando o mod passar a depender de algo que só existe num proxy mais
  novo, ou quando o release fixado tiver um defeito que quem instala não deve
  receber. Um release comum do proxy não exige mudá-la.
- Ela só pode apontar para um release publicado com os binários. Quem instala o
  mod pela primeira vez recebe o que está em `main`, seja qual for a `version`;
  quem já o tem só recebe quando a `version` em
  `claude-mod/.claude-plugin/plugin.json` aumenta. Por isso, se o mod depende do
  release que está saindo (hoje, o v0.32.0):
  1. faça o commit `chore: release` no branch e envie só a tag (o workflow
     compila qualquer tag `v*`);
  2. espere `gh release view v<REQUIRED_PROXY>` listar os binários e os `.sha256`;
  3. só então leve o branch a `main`, sem squash, para a tag ficar no histórico;
  4. aumente a `version` do mod, nesse mesmo merge ou depois.
- O mod recusa qualquer proxy numerado abaixo de `REQUIRED_PROXY`. Builds debug
  se identificam como `<versão>-dev` e são aceitos com qualquer número: é o que
  deixa o desenvolvimento e o e2e funcionarem antes do release. Um
  `cargo build --release` local não tem o sufixo e segue a regra dos usuários.
- `MOD_API` (em `src/lib.rs` e em `claude-mod/hooks/register.tsx`) é o número do
  contrato entre os dois. O mod só aceita um proxy com o mesmo número e, se não
  bater, diz qual lado atualizar. Aumente-o nos dois arquivos, e só então,
  quando uma mudança quebrar o outro lado: rota, campo ou cabeçalho que o mod
  usa removido ou com outro sentido. Campo ou rota novos e opcionais não contam.
  Nunca mude `version` e `api` nas respostas: é por eles que um mod antigo
  descobre que precisa ser atualizado. Ao aumentar `MOD_API`, aumente também
  `REQUIRED_PROXY` para o primeiro release com o número novo.
- Ao mudar `install.sh` ou `install.ps1`, copie-os para `claude-mod/scripts/`;
  `e2e/install.test.ts` (no CI) falha se divergirem.

### Regras
- Todos os 4 primeiros itens acima devem passar **antes** de `git commit` /
  `git push`. Se qualquer um falhar, corrija e re-verifique os quatro.
- O projeto usa `missing_docs = "deny"`: todo item público precisa de `///`.
- Não rode só `cargo test` — o CI reprova em `cargo fmt`/`cargo clippy` mesmo
  com os testes verdes (foi o que causou CI vermelho em `cc1b86c`).
- O build compila SQLCipher com OpenSSL vendorizado: `perl` precisa estar no
  PATH (Strawberry Perl no Windows). No CI o Perl já vem na imagem. No Linux,
  as bindings do Secret Service precisam de `libdbus-1-dev` e `pkg-config`.

### Testes e2e nunca tocam o store real

O store de credenciais vive em `<config dir>/accounts.db` com a chave no cofre
do SO (`%APPDATA%\local-proxy\config\accounts.db` no Windows). Um `auth.json`
legado ainda pode existir e é migrado (renomeado para `auth.json.migrated`) na
primeira leitura — um teste que rode contra o diretório real mexe nas
credenciais do usuário.

Todo suite que precise semear credenciais usa `isolatedConfigDir()` de
`e2e/helpers.ts`, que cria um diretório temporário e devolve o env
`LOCAL_PROXY_CONFIG_DIR` apontando para ele (o proxy e os subcomandos da CLI
respeitam essa variável). Passe esse env ao `startProxy` e escreva o
`auth.json` dentro do diretório retornado:

```ts
const { dir, env } = isolatedConfigDir();
writeFileSync(authStorePath(dir), JSON.stringify({ meu_provider: { type: "api", key: "k" } }));
const proxy = await startProxy(cfg, undefined, env);
```

Nunca faça backup/restore do arquivo real: uma restauração que não roda é uma
perda silenciosa de credenciais. O prefixo do diretório temporário não pode
começar com `local-proxy-e2e-` (o `stopProxy` varre temporários com esse
prefixo e apagaria o store de outro suite).

### Testes unitários (Rust) nunca tocam o store real

O mesmo vale para `cargo test`. Todo teste que leia ou escreva credenciais pega
o `TEST_STATE_LOCK` e aponta `LOCAL_PROXY_CONFIG_DIR` para um diretório
temporário enquanto roda:

```rust
let _guard = crate::TEST_STATE_LOCK.lock().unwrap();
std::env::set_var("LOCAL_PROXY_CONFIG_DIR", &dir);
// ... ports.credentials / build_runtime_state / settings::* / etc ...
std::env::remove_var("LOCAL_PROXY_CONFIG_DIR");
```

O lock serializa todos os testes que mexem no env (adapters e application).
As credenciais passam pelo port `CredentialStore`; testes de lógica pura podem
usar fakes (`application::testing`) em vez do store real. Como defesa extra,
`with_db` em `adapters/outbound/credential_store.rs` falha
em `cfg(test)` sem `LOCAL_PROXY_CONFIG_DIR`: um teste esquecido falha alto em
vez de migrar o store real — foi assim que o `auth.json` do usuário foi
migrado por engano em 06/10/2026 (teste
`rebuild_merges_catalog_with_overlay_and_reapplies`, que chamava
`build_runtime_state` sem isolar o diretório).
