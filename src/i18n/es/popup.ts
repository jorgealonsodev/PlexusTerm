import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "Terminal emergente: {name}",
  shell: "Shell",
  close: "Cerrar el terminal emergente",
  hideHint: "{shortcut} lo oculta",
  exited: "Terminó con el código {code}",
  paletteItem: "Emergente: {name}",
  settings: {
    group: "Comandos emergentes",
    help: "Comandos que se abren en un terminal sobre la pestaña actual sin cambiar sus paneles, como lazygit o htop. Cada uno se ejecuta en este equipo, en la carpeta del terminal local activo (si no, en la carpeta de inicio), desde la paleta de comandos (Emergente: nombre) y con su atajo. El terminal emergente se cierra cuando termina el comando; un comando que falla sigue abierto para mostrar por qué.",
    name: "Nombre del comando emergente {n}",
    namePlaceholder: "lazygit",
    command: "Línea de comandos del comando emergente {n}",
    commandPlaceholder: "lazygit",
    shortcut: "Atajo del comando emergente {n}",
    clearShortcut: "Quitar el atajo del comando emergente {n}",
    remove: "Eliminar el comando emergente {n}",
    add: "Añadir comando emergente",
    invalidName: "Ponle un nombre de 1 a {max} caracteres.",
    invalidCommand: "Escribe el comando en una sola línea, de hasta {max} caracteres.",
    shortcutHelp: "El atajo de Shell emergente oculta el terminal emergente y lo vuelve a mostrar, ejecute lo que ejecute: oculto, sigue en marcha. El atajo propio de un comando hace lo mismo con su terminal emergente y sustituye a otro. Solo hay un terminal emergente abierto a la vez.",
  },
};
