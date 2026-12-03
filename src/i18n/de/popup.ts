import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "Popup-Terminal: {name}",
  shell: "Shell",
  close: "Popup-Terminal schließen",
  hideHint: "{shortcut} blendet es aus",
  exited: "Mit Code {code} beendet",
  paletteItem: "Popup: {name}",
  settings: {
    group: "Popup-Befehle",
    help: "Befehle, die sich in einem Terminal über dem aktuellen Tab öffnen, ohne seine Bereiche zu ändern, etwa lazygit oder htop. Jeder läuft auf diesem Computer im Ordner des aktiven lokalen Terminals (sonst im Startordner), aus der Befehlspalette (Popup: Name) und über sein Tastenkürzel. Das Popup schließt sich, wenn der Befehl endet; ein fehlgeschlagener Befehl bleibt offen und zeigt den Grund.",
    name: "Name des Popup-Befehls {n}",
    namePlaceholder: "lazygit",
    command: "Befehlszeile des Popup-Befehls {n}",
    commandPlaceholder: "lazygit",
    shortcut: "Tastenkürzel des Popup-Befehls {n}",
    clearShortcut: "Tastenkürzel des Popup-Befehls {n} entfernen",
    remove: "Popup-Befehl {n} entfernen",
    add: "Popup-Befehl hinzufügen",
    invalidName: "Gib einen Namen mit 1 bis {max} Zeichen an.",
    invalidCommand: "Schreibe den Befehl in eine Zeile, höchstens {max} Zeichen.",
    shortcutHelp: "Das Tastenkürzel der Popup-Shell blendet das Popup aus und wieder ein, egal was darin läuft: ausgeblendet läuft es weiter. Das eigene Tastenkürzel eines Befehls tut dasselbe für sein Popup und ersetzt ein anderes. Es ist immer nur ein Popup offen.",
  },
};
