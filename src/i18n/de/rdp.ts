import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in German. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "Für Remotedesktops nicht verfügbar",
  view: {
    label: "Remotedesktop {address}",
    notYet: "Remotedesktopverbindungen sind in dieser Version noch nicht verfügbar.",
  },
  form: {
    host: "Remote-Host",
    hostPlaceholder: "Host oder DOMÄNE\\Benutzer@Host:Port",
    namePlaceholder: "DOMÄNE\\Benutzer@Host",
    domain: "Domäne (optional)",
    resolution: "Auflösung",
    fit: "An den Bereich anpassen",
    fixed: "Feste Größe",
    width: "Breite",
    height: "Höhe",
    scale: "Skalierung",
    scaleAuto: "Dem Bildschirm folgen",
    performance: "Leistungsprofil",
    performanceAuto: "Automatisch",
    performanceLan: "LAN",
    performanceBroadband: "Breitband",
    performanceLow: "Geringe Bandbreite",
    adminSession: "Mit der Administratorsitzung (Konsole) verbinden",
    clipboard: "Zwischenablage teilen",
    allowNonNla: "Anmeldungen ohne Authentifizierung auf Netzwerkebene (NLA) zulassen",
    nonNlaWarning: "Das Passwort wird auf dem Remote-Anmeldebildschirm eingegeben; der Server sieht es, bevor er Sie authentifiziert.",
    gateway: "RD-Gateway (nur nativer Client)",
    gatewayUser: "Gateway-Benutzername",
    passwordNote: "Das Passwort wird nie mit der Sitzung gespeichert: Es wird beim Verbinden abgefragt.",
    addressInvalid: "Geben Sie die Adresse als [DOMÄNE\\]Benutzer@Host[:Port] ein",
    controlCharacters: "Die Felder dürfen keine Steuerzeichen wie Tabulatoren oder Zeilenumbrüche enthalten",
    invalidValue: "Eine Einstellung hat einen Wert, den diese Version nicht speichern kann",
    usernameBackslash: "Der Benutzername darf kein \\ enthalten: Geben Sie die Domäne im Feld Domäne ein",
    domainInvalid: "Die Domäne darf weder \\ noch @ enthalten",
    sizeRange: "Breite und Höhe müssen ganze Zahlen von {min} bis {max} sein",
  },
  quickConnect: {
    protocol: "Protokoll",
    title: "RDP-Sitzung",
    address: "Adresse",
    addressPlaceholder: "DOMÄNE\\Benutzer@Host:Port",
  },
  import: {
    skippedInvalid: "RDP-Sitzungen mit ungültiger Adresse, ungültigem Port oder Benutzernamen",
  },
  palette: {
    newConnection: "Neue RDP-Verbindung",
  },
};
