import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Spanish. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "No disponible en escritorios remotos",
  view: {
    label: "Escritorio remoto {address}",
    notYet: "Las conexiones de escritorio remoto aún no están disponibles en esta versión.",
  },
  form: {
    host: "Host remoto",
    hostPlaceholder: "host o DOMINIO\\usuario@host:puerto",
    namePlaceholder: "DOMINIO\\usuario@host",
    domain: "Dominio (opcional)",
    resolution: "Resolución",
    fit: "Ajustar al panel",
    fixed: "Tamaño fijo",
    width: "Ancho",
    height: "Alto",
    scale: "Escala",
    scaleAuto: "Seguir la pantalla",
    performance: "Perfil de rendimiento",
    performanceAuto: "Automático",
    performanceLan: "Red local (LAN)",
    performanceBroadband: "Banda ancha",
    performanceLow: "Ancho de banda bajo",
    adminSession: "Conectar a la sesión de administración (consola)",
    clipboard: "Compartir el portapapeles",
    allowNonNla: "Permitir inicios de sesión sin autenticación a nivel de red (NLA)",
    nonNlaWarning: "La contraseña se escribe en la pantalla de inicio de sesión remota; el servidor la ve antes de autenticarte.",
    gateway: "Puerta de enlace de Escritorio remoto (solo cliente nativo)",
    gatewayUser: "Usuario de la puerta de enlace",
    passwordNote: "La contraseña nunca se guarda con la sesión: se pide al conectar.",
    addressInvalid: "Escribe la dirección como [DOMINIO\\]usuario@host[:puerto]",
    controlCharacters: "Los campos no pueden contener caracteres de control, como tabuladores o saltos de línea",
    invalidValue: "Un ajuste tiene un valor que esta versión no puede guardar",
    usernameBackslash: "El nombre de usuario no puede contener \\: escribe el dominio en el campo Dominio",
    domainInvalid: "El dominio no puede contener \\ ni @",
    sizeRange: "El ancho y el alto deben ser números enteros entre {min} y {max}",
  },
  quickConnect: {
    protocol: "Protocolo",
    title: "Sesión RDP",
    address: "Dirección",
    addressPlaceholder: "DOMINIO\\usuario@host:puerto",
  },
  import: {
    skippedInvalid: "Sesiones RDP con una dirección, un puerto o un nombre de usuario no válidos",
  },
  palette: {
    newConnection: "Nueva conexión RDP",
  },
};
