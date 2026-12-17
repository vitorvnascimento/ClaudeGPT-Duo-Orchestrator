<p align="center">
  <a href="README.md"><img src="docs/assets/lang-en.svg" alt="English" height="40"></a>
  <a href="README.pt-BR.md"><img src="docs/assets/lang-pt.svg" alt="Português" height="40"></a>
  <a href="README.es.md"><img src="docs/assets/lang-es.svg" alt="Español" height="40"></a>
</p>

<p align="center">
  <img src="docs/assets/hero.svg" alt="Duo Orchestrator: Claude Code, Codex y Gemini a través de un puente que lo revisa todo" width="100%">
</p>

# Duo Orchestrator by Fusic

**Un orquestador multiagente local y de código abierto para Claude Code, Codex y Gemini.**

Claude Code, Codex y Gemini trabajan en la misma tarea, y cada parte va al modelo que mejor la hace. Todo corre en tu computadora, con las CLI oficiales y las suscripciones que ya tienes.

| Última versión | Licencia | Funciona en | Dependencias en ejecución |
| --- | --- | --- | --- |
| [v0.7.2](https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.7.2) | [MIT](LICENSE) | macOS y Windows (Linux sin probar) | ninguna |

## Qué hace

Sigues hablando con Claude Code o Codex como siempre. Ese agente es el **cerebro**. Cuando una tarea tiene partes que encajan con modelos distintos (código, una revisión, una ilustración), el cerebro envía cada parte al mejor modelo de tus cuentas. `duo`, el puente, ejecuta la CLI oficial de ese modelo y revisa el resultado antes de que el cerebro lo vea.

<p align="center"><img src="docs/assets/flow-es.svg" alt="Cómo avanza una tarea: tú pides, duo elige el mejor modelo, el ejecutor trabaja aislado, duo revisa el resultado" width="100%"></p>

```text
Tú: "/duo-delegate crea la página de inicio y una ilustración de robot en assets/robo.png"

Claude (Opus 5.5, cerebro)  ── escribe el HTML/CSS
          │
          └─ duo delegate ──▶ Codex (GPT-6-Astra) ── genera assets/robo.png
                               │
                               └─ duo revisa: solo cambió assets/, PNG válido de 1254×1254,
                                  modelo que corrió de verdad: gpt-6-astra (según el log del propio Codex)
```

## Qué incluye

| Parte | Qué es |
| --- | --- |
| Comando `duo` | El puente. Delega, revisa, informa e integra. Escrito en TypeScript y compilado a Node.js puro. |
| Skill `duo-delegate` | Instrucciones para Claude Code (`/duo-delegate`) y Codex (`$duo-delegate`). `duo init` las agrega a cada proyecto. |
| Enrutador de modelos | `duo recommend` elige ejecutor y modelo según el historial verificado de tu proyecto. Ninguna IA participa en esa elección. |
| Ejecutores en paralelo | Hasta 4 a la vez por defecto, cada uno en su propio worktree de Git. |
| Ejecutor Gemini | Opcional y apagado por defecto. Usa la CLI de Antigravity (`agy`) con tu suscripción Google AI Pro y puede crear imágenes. |
| Informes | `duo status` y `duo report` muestran qué corrió, tiempo y tokens. `duo report --json` muestra también el modelo que corrió de verdad (`model.reported`), cuando la CLI lo informa. |
| Formatos de pedido | Esquemas JSON en [`schemas/`](schemas/). |

## ¿Es seguro usarlo?

**Respuesta corta:** corre solo en tu computadora, usa solo tus propias sesiones y revisa cada cambio antes de que lo aceptes. No necesita clave de API y no tiene servidor propio. Tus pedidos van solo a los proveedores que ya usas (Anthropic, OpenAI y, si lo activas, Google), mediante sus propias CLI.

<p align="center"><img src="docs/assets/safety-es.svg" alt="Capas por las que pasa cada delegación: tu sesión, alcance, sin shell, aislamiento, verificación, registros limpios" width="100%"></p>

**Qué hace duo**

- Llama solo a las CLI oficiales `claude` y `codex`, y a `agy` si activas Gemini. No reutiliza tokens ni llama a endpoints privados.
- Quita las variables de clave de API y de gateway antes de iniciar un ejecutor. Una CLI configurada para cobrar por API queda bloqueada (perfil `subscription-only`).
- Bloquea la delegación a una cuenta hasta que confirmes en `.duo/config.json` que el uso extra o los créditos están apagados o te parecen aceptables. Esta opción empieza en `false`.
- Rechaza rutas fuera del proyecto, `..`, enlaces simbólicos y archivos protegidos como `.env`, claves, `.git` y `.duo`.
- Inicia cada ejecutor sin shell. El pedido entra por la entrada estándar, con argumentos fijos, tiempo límite y límite de salida.
- Revisa qué cambió de verdad (por el hash de los archivos) y lo compara con lo que dijo el modelo. Solo ejecuta un comando de prueba cuando el pedido lo incluye y está en tu lista `acceptance.allowedCommands`. Cada entrada vale como prefijo: `["npm","test"]` también permite `npm test -- --watch`, así que lista solo comandos en los que confíes con cualquier argumento extra. Un "listo" con una prueba fallando pasa a `failed`.
- Hace las revisiones en modo de solo lectura.
- Guarda sus registros en la carpeta `.duo/` de tu proyecto, que Git ignora. Los secretos se ocultan y el razonamiento del modelo se quita antes de escribir.

**Qué no hace duo nunca**

- Nunca envía tu código, pedidos o registros a un servidor propio. No existe un servidor de duo.
- Nunca ejecuta `git reset --hard`, `git clean` ni `git stash`, y nunca deshace tu trabajo. `duo apply` integra un parche solo si tus archivos no cambiaron mientras tanto.
- Nunca instala nada por su cuenta. La búsqueda de versiones es anónima (sin token, sesión ni correo), corre como mucho una vez al día y solo muestra un aviso. Apágala con `DUO_NO_UPDATE_CHECK=1`.
- Nunca cambia a una API de pago ni compra créditos cuando se acaba la cuota.

**Límites que avisamos de antemano**

- Por defecto, las tareas de Claude y Codex corren en tu propio checkout, contenidas por el sandbox de Codex o por las reglas de permisos de Claude. Pide `isolation: worktree` para tener un worktree de Git aparte; Gemini y computer use siempre usan uno.
- El ejecutor Codex puede leer cualquier archivo que tu usuario pueda leer. Su sandbox limita la escritura y la red, no la lectura.
- Algunas barreras son cooperativas (el bloqueo, `DUO_DEPTH`, las listas de comandos prohibidos). Las que se imponen son el sandbox de Codex, el modo de permisos de Claude y la revisión posterior del propio duo.
- La ocultación de secretos funciona por patrones de texto. Un secreto con un formato desconocido puede pasar.
- El ejecutor Claude carga tu configuración de usuario, así que un hook personal que bloquee la escritura hace fallar la delegación. El ejecutor Codex apaga tus hooks y plugins por defecto, y Gemini corre con un perfil privado.

**Compruébalo tú mismo**

- El código está en [`src/`](src/). [`package.json`](package.json) no tiene dependencias en ejecución, solo `typescript` y `@types/node` para desarrollo.
- `npm test` ejecuta la batería de pruebas sin conexión. No llama a ningún modelo.
- `duo doctor` muestra versiones, tipo de sesión y conflictos sin llamar a ningún modelo.
- Política de seguridad y reporte privado de vulnerabilidades: [SECURITY.md](SECURITY.md).

## Requisitos

| Elemento | Cómo conseguirlo |
| --- | --- |
| Node.js 22.12 o más nuevo, y Git | [nodejs.org](https://nodejs.org) (o `brew install node`) |
| CLI de Claude Code 2.1.280 o más nueva, con plan Pro o Max | `npm install -g @anthropic-ai/claude-code`, luego `claude` y `/login` |
| CLI de Codex con cuenta ChatGPT Plus o Pro | `npm install -g @openai/codex`, luego `codex login` |
| Opcional: CLI de Antigravity (`agy` 1.5.30 a 1.5.32; la 1.5.32 por ahora solo en macOS) | Solo para el ejecutor Gemini. Detalles en la [guía completa](docs/guide.md#gemini-executor-opt-in) (en inglés y portugués). |

Las extensiones de VS Code no ponen las CLI en el PATH, así que instala las CLI aunque ya uses las extensiones. Compruébalo con `claude --version` y `codex --version`. Con una cuenta basta para empezar, pero duo está hecho para combinar las dos.

## Instalación

**Opción 1: clonar y enlazar** (recomendada, fácil de actualizar)

```bash
git clone https://github.com/vitorvnascimento/duo-orchestrator.git duo-orchestrator
cd duo-orchestrator
npm ci
npm run build
npm link
duo --version
```

Para actualizar, vuelve a ejecutar `git pull`, `npm ci`, `npm run build` y `npm link` en esa carpeta.

**Opción 2: paquete de la release** (sin compilar)

```bash
npm install -g https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz
duo --version
```

Con esta opción, `duo update --apply` instala las versiones nuevas. Para quitarlo: `npm uninstall -g duo-orchestrator`.

## Primer uso

Los pasos van en orden, dentro de un proyecto que sea un repositorio Git.

1. Activa duo en el proyecto. El primer comando solo muestra lo que crearía.

   ```bash
   cd ~/mi-proyecto
   duo init
   duo init --apply
   ```

2. Abre `.duo/config.json`. Lista en `acceptance.allowedCommands` los comandos de prueba que duo puede ejecutar, por ejemplo `[["npm","test"]]`. Luego revisa el uso extra en la configuración de claude.ai y ChatGPT y pon `billing.acknowledgeUnverifiableExtraUsage` en `true` para cada cuenta que puede recibir trabajo.

3. Comprueba que todo esté listo. Ninguno de los dos comandos gasta cuota.

   ```bash
   duo doctor
   duo models
   ```

4. Pide el trabajo. En Claude Code escribe `/duo-delegate` seguido de la tarea. En Codex escribe `$duo-delegate`. Aprueba el comando `duo delegate` cuando el cerebro lo pida.

## Comandos

| Comando | Qué hace |
| --- | --- |
| `duo doctor` | Revisa versiones, tipo de sesión y conflictos, sin llamar a un modelo. |
| `duo init --apply` | Agrega la configuración y las skills a un proyecto, con vista previa y copia de seguridad. |
| `duo models` | Lista los modelos de tus cuentas conectadas. |
| `duo recommend --kind review` | Sugiere ejecutor, modelo y esfuerzo para un tipo de tarea, según la evidencia del proyecto. |
| `duo delegate --request <archivo>` | Ejecuta una delegación e imprime el resultado revisado en JSON. |
| `duo status` / `duo report` | Muestra tareas, tiempo y tokens. Usa `duo report --json` para ver el modelo que corrió de verdad (`model.reported`), cuando la CLI lo informa. |
| `duo apply --task-id <id>` | Integra el parche de una tarea hecha en un worktree. |
| `duo cancel --run-id <id>` | Detiene una ejecución y sus procesos. |
| `duo handoff --to <cliente>` | Escribe una nota de traspaso para cambiar de cerebro. |
| `duo update` | Busca una versión nueva. `--apply` la instala. |

## Probado

La v0.7.2 se probó en macOS el 17/12/2026 con Claude Code 2.1.351, Codex CLI 0.178.0 y `agy` 1.5.32.

- macOS: 1537 pruebas sin conexión con 0 fallos, 17 de 17 delegaciones reales de punta a punta, 23 de 23 comprobaciones de Gemini el 16/12 (una nueva ronda el 17/12 dio 20 de 23: cuota de imágenes agotada, una sonda de navegador que el modelo no intentó y una comprobación de aislamiento del perfil que vio otra app ejecutando `agy` en el perfil real; esa última causa es probable, pero no confirmada) y calidad 100/100.
- Windows: no se volvió a probar para la 0.7.2. Sigue en `agy` 1.5.31, probado por última vez con la v0.7.1 (pruebas sin conexión con 0 fallos, delegaciones reales en las tres direcciones, 35 de 36 comprobaciones de Gemini).

La evidencia está en [docs/evidencias/](docs/evidencias/) y el historial en [CHANGELOG.md](CHANGELOG.md).

## Más información

- [Guía completa](docs/guide.md): selección adaptativa de modelo, cuotas, ejecutores en paralelo, computer use, Gemini, notas de Windows y todas las limitaciones conocidas (en inglés y portugués).
- [docs/autenticacao.md](docs/autenticacao.md): sesiones oficiales, perfil solo suscripción y uso extra (en portugués).
- [docs/compatibilidade.md](docs/compatibilidade.md): versiones de las CLI observadas (en portugués).
- [SECURITY.md](SECURITY.md): modelo de seguridad y cómo reportar un problema.

## Licencia

[MIT](LICENSE). Solo el mantenedor publica releases; el repositorio es público para leer y usar.
