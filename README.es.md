[English](README.md) · Español · [Euskara](README.eu.md) · [Русский](README.ru.md)

# Conector MCP no oficial para Tukonta

Con el conector puedes usar Tukonta desde una aplicación de chat en tu ordenador. Puedes consultar facturas, gastos e ingresos, cotejar gastos con una hoja de cálculo y preparar borradores de facturas. Para emitir una factura o enviarla por correo electrónico, tienes que confirmar la operación.

> **Proyecto no oficial e independiente desarrollado y mantenido por Hospitality Intelligence Technologies, S.L., que también ofrece soporte técnico.**
>
> Este proyecto no está afiliado a Gesfiser Ibr, S.L. (Tukonta) ni cuenta con su respaldo. Gesfiser Ibr, S.L. no ha revisado este software, no ofrece soporte técnico para él ni asume responsabilidad alguna por su funcionamiento.
>
> «Tukonta» es una marca registrada de su titular y se utiliza únicamente para indicar compatibilidad.
>
> Este software no ofrece asesoramiento fiscal, jurídico ni contable.

## Privacidad

El conector se ejecuta en tu ordenador. Tus datos no pasan por los servidores de Hospitality Intelligence Technologies, S.L. Cuando usas el conector, los resultados de las consultas a Tukonta, incluidos los datos de facturas, clientes, proveedores, ingresos y gastos, se envían al asistente de IA que utilizas. El proveedor del asistente de IA puede tratar y almacenar estos datos según su propia política de privacidad, incluso fuera de la Unión Europea. Antes de conectarte, comprueba que las condiciones de tratamiento de datos de tu asistente de IA cumplen tus requisitos. [Política de privacidad](https://github.com/hospinteltech/tukonta-mcp/blob/main/PRIVACY.md)

## Qué necesitas

- Un plan de pago de Tukonta con acceso a la API. Pide al titular de la empresa que cree una clave de API en la aplicación web de Tukonta, en **Configuración → Claves de API**. [Guía de claves de API de Tukonta](https://developers.tukonta.com/empezar/autenticacion/)
- Claude Desktop, Codex App, Codex CLI o Claude Code. El conector funciona en tu ordenador. La interfaz del servidor está disponible en inglés, español, euskera y ruso. Elige el idioma en la página donde conectas tu empresa o configúralo con la variable `TUKONTA_MCP_LANG`. Por defecto se usa el idioma del sistema.

## Instalación

### Claude Desktop

Descarga el archivo `.mcpb` para tu ordenador desde [GitHub Releases](https://github.com/hospinteltech/tukonta-mcp/releases). Haz doble clic en el archivo y sigue las indicaciones. También puedes abrir **Settings → Extensions → Advanced settings → Install Extension…** en Claude Desktop y seleccionar el archivo. [Guía de instalación de Claude Desktop](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

Los paquetes `.mcpb` no están firmados. Compara el hash SHA-256 del archivo descargado con el valor que figura en el archivo `SHA256SUMS.txt` de la misma versión.

### Codex App, Codex CLI y Claude Code

Instala Node.js 22 LTS (22.13 o posterior) o una versión más reciente compatible, con npm.

Abre un terminal en el mismo entorno en el que usas la aplicación de chat y ejecuta el comando de instalación.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup
```

Elige las aplicaciones que quieres conectar y reinícialas. Si ya hay claves de Tukonta en Codex, el instalador te pregunta si quieres trasladarlas a un almacenamiento protegido. [Configuración manual para desarrolladores](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#install-from-source)

Los perfiles configurados manualmente con `TUKONTA_API_KEY` o con `keyEnv` en `config.json` no pasan por la página de conexión. Se aplica el mismo [aviso de privacidad](#privacidad).

## Primeros pasos

Empieza con Sandbox, el entorno de pruebas de Tukonta. Úsalo para conectarte por primera vez, probar peticiones y aprender cómo funcionan las tarjetas de vista previa y las confirmaciones. Al principio, Sandbox contiene una copia de los datos de tu empresa, tus clientes, tus proveedores y tus productos. En esa copia no se incluyen facturas, gastos ni ingresos. Las facturas que creas en Sandbox se marcan como documentos de prueba. No se envía nada a Hacienda y las facturas solo se envían a la dirección de correo electrónico de tu cuenta de Tukonta. Sandbox permite 100 facturas al mes y 20 correos con facturas al día. Para obtener una clave de Sandbox, el titular de la empresa abre **Configuración → Claves de API** en Tukonta y elige **Crear entorno de pruebas**. Las claves de Sandbox empiezan por `tuk_test_`. Cuando te sientas cómodo, añade una conexión de Producción para tus datos reales. Puedes mantener ambas y elegir la empresa en el chat. [Sandbox de Tukonta](https://developers.tukonta.com/empezar/entorno-de-pruebas/)

1. Abre un chat nuevo y escribe **«Añade una empresa»**.
2. Sigue el enlace a la página de configuración en tu ordenador. Introduce allí la clave de API de Tukonta y selecciona **Comprobar**.
3. Comprueba el nombre de la empresa, el NIF y el entorno. Selecciona **Guardar** y vuelve al chat.

Prueba alguna de estas peticiones en el chat.

- «Muéstrame las empresas que tengo conectadas».
- «Muéstrame las facturas pendientes de cobro de noviembre».
- «Coteja los gastos de noviembre con esta hoja de cálculo».
- «Prepara un borrador de factura para el cliente Rivera por dos horas de consultoría a 50 € la hora más IVA».
- «Emite una factura a partir de este borrador en la serie SERIE1».
- «Envía la factura F2026-3 al cliente por correo electrónico».

También puedes pedirle al asistente que modifique una conexión, elija una empresa predeterminada o elimine una conexión. Si eliminas una conexión, se borran de este ordenador tanto la conexión como la clave guardada. Tus datos se conservan en Tukonta.

## Seguridad de las operaciones

- Las conexiones nuevas permiten consultar datos. Para hacer cambios, el titular de la empresa debe habilitar la escritura en la conexión y proporcionar una clave con ese permiso.
- Antes de hacer un cambio en Tukonta, el chat muestra una vista previa y espera tu confirmación. En Producción, las siguientes operaciones requieren una aplicación con ventana de confirmación, como Codex. [Reglas de confirmación](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/write-design.md#production)
  - Emitir una factura, revertir su emisión, editar una factura emitida o enviar una factura por correo electrónico.
  - Eliminar un cliente, un proveedor o un documento.
  - Editar un gasto confirmado (por ejemplo, cambiar su nota o su calendario de pagos), devolverlo al estado de borrador, adjuntarle un PDF o sustituir el PDF adjunto.
  - Marcar o desmarcar un cobro o un pago en una factura, un gasto o un ingreso.
  - Modificar el calendario de cobros de un ingreso si hay al menos una cuota marcada como cobrada.
  - En el calendario de cobros de una factura en borrador, cambiar la marca de cobro, el importe o la fecha de una cuota ya cobrada, o añadir o eliminar una cuota marcada como cobrada.
  - Crear una factura, un gasto o un ingreso con al menos una cuota ya marcada como pagada o cobrada.
- Si la operación se confirma en el chat, el servidor no puede verificar quién ha dado su consentimiento. El propio asistente puede darlo. Para las empresas en Producción, activa **Confirmar cada escritura en un cuadro de diálogo** en la página de conexión de la empresa.
- Sandbox es el entorno de pruebas. Producción usa los datos reales de la empresa y las respuestas llevan la marca `PRODUCTION —`. Comprueba la empresa y el entorno en la vista previa antes de confirmar.
- Introduce la clave de API solo en la página de configuración local. El conector la guarda en el almacén seguro del sistema o, si no está disponible, en un archivo al que solo puede acceder tu cuenta de usuario.

## Herramientas

Pide lo que necesitas con tus propias palabras. La aplicación de chat elige la herramienta.

| Herramienta | Qué hace |
|---|---|
| `list_companies` | Muestra las empresas conectadas y, para cada conexión, el entorno y los permisos. |
| `add_company` | Abre la página para conectar una empresa. |
| `update_company` | Abre la configuración de una conexión existente. |
| `remove_company` | Elimina una conexión y su clave guardada tras la confirmación. |
| `set_default_company` | Selecciona la empresa predeterminada. |
| `get_company` | Muestra los datos de la empresa, las series de facturación y sus actividades. |
| `find_party` | Busca clientes o proveedores. |
| `get_party` | Abre la ficha de un cliente o proveedor. |
| `list_documents` | Enumera facturas, gastos o ingresos con filtros. |
| `get_document` | Abre la ficha de una factura, un gasto o un ingreso concreto. |
| `get_invoice_pdf` | Guarda el PDF de una factura en tu ordenador. |
| `prepare_party` | Prepara la creación, edición o eliminación de un cliente o proveedor. |
| `prepare_invoice` | Prepara la creación o edición de un borrador de factura. |
| `prepare_issue_invoice` | Muestra una vista previa de la emisión de una factura en la serie elegida. |
| `prepare_invoice_correction` | Muestra una vista previa antes de crear un borrador de factura rectificativa, editar una factura emitida o devolverla al estado de borrador. |
| `prepare_email_invoice` | Muestra la factura o el borrador y el destinatario del correo. |
| `prepare_expense` | Prepara la creación, la edición o el cambio de estado de un gasto. |
| `prepare_attach_expense_pdf` | Prepara la incorporación o sustitución del PDF de un gasto existente. |
| `prepare_income` | Prepara el registro o la edición de un ingreso a partir de un documento externo. |
| `prepare_delete_document` | Muestra una vista previa de la eliminación de un borrador de factura, un gasto o un ingreso, siempre que la operación esté permitida. |
| `prepare_payment` | Muestra una vista previa antes de marcar o desmarcar un cobro o un pago. |
| `confirm_operation` | Confirma una operación desde su vista previa. |

[Cobertura de la API y filtros](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/api-coverage.md) · [Cómo cotejar los gastos con una lista](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#expense-reconciliation-and-result-completeness)

## Actualizar, comprobar y desinstalar

Para actualizar la extensión de Claude Desktop, descarga el nuevo archivo `.mcpb` y ábrelo. Para quitar la extensión, usa los ajustes de extensiones de Claude Desktop.

Para actualizar o volver a una versión anterior, repite el comando de instalación con la [versión del paquete npm](https://www.npmjs.com/package/@hospinteltech/tukonta-mcp?activeTab=versions) que quieras.

Ejecuta el comando de comprobación para ver la versión instalada y comprobar la conexión.

```sh
npx -y @hospinteltech/tukonta-mcp@latest setup --check
```

Para desinstalar el conector, ejecuta este comando.

```sh
npx -y @hospinteltech/tukonta-mcp@latest uninstall
```

El desinstalador te pregunta por separado si quieres borrar las conexiones de empresa y las claves guardadas.

## Solución de problemas

- **Tukonta o el comando de instalación fallan durante los partidos de fútbol (España).** Por orden judicial, Movistar, O2, Vodafone, MásOrange, Digi y sus submarcas bloquean direcciones IP a petición de LaLiga durante los partidos, sobre todo los fines de semana. Los bloqueos también afectan a direcciones compartidas de Cloudflare. La API de Tukonta, npm y nodejs.org usan Cloudflare. Por eso pueden fallar las peticiones del chat, el comando de instalación o una actualización aunque otras webs funcionen. En el chat aparece un error como «No se pudo conectar con api.tukonta.com…». Espera a que termine el partido y vuelve a intentarlo, o usa otra conexión, como los datos móviles de otro operador o una VPN. Algunas direcciones de VPN también están bloqueadas. [Comprueba si hay bloqueos activos](https://hayahora.futbol/) · [Sobre los bloqueos (bandaancha.eu)](https://bandaancha.eu/bloqueos-futbol)
- **Error de conexión o de Cloudflare.** Comprueba que tienes conexión a Internet y que puedes abrir Tukonta en el navegador. Si aparece un bloqueo de Cloudflare, contacta con el administrador de tu red.
- **El comando se detiene o falla.** Actualiza Node.js y npm y vuelve a ejecutar el comando.
- **Codex en Windows.** Si usas Codex en WSL, ejecuta el comando de instalación en WSL. Si usas Codex directamente en Windows, ejecútalo en PowerShell. Cuando termine la instalación del conector, reinicia Codex.
- **No aparecen las herramientas del conector o falla la conexión de una empresa.** Reinicia la aplicación y usa el comando de comprobación indicado arriba. Añade `--verbose` para ver más detalles. [Más pasos de diagnóstico](https://github.com/hospinteltech/tukonta-mcp/blob/main/docs/development.md#troubleshooting)

## Soporte

Hospitality Intelligence Technologies, S.L. desarrolla el conector y ofrece soporte técnico. Para hacer preguntas o comunicar errores, usa [GitHub Issues](https://github.com/hospinteltech/tukonta-mcp/issues). Para problemas de seguridad, usa el [canal privado de notificación de vulnerabilidades](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md).

El soporte de Tukonta no atiende consultas sobre este conector. Contacta con Tukonta solo para cuestiones relacionadas con tu cuenta de Tukonta.

## Licencia

MIT © HospIntelTech. [Texto de la licencia](LICENSE)

## Colaboración y seguridad

[Cómo colaborar](https://github.com/hospinteltech/tukonta-mcp/blob/main/CONTRIBUTING.md) · [Cómo informar de un problema de seguridad](https://github.com/hospinteltech/tukonta-mcp/blob/main/SECURITY.md)
