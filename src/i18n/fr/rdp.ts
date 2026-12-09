import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in French. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "Non disponible pour les bureaux à distance",
  view: {
    label: "Bureau à distance {address}",
    notYet: "Les connexions Bureau à distance ne sont pas encore disponibles dans cette version.",
  },
  form: {
    host: "Hôte distant",
    hostPlaceholder: "hôte ou DOMAINE\\utilisateur@hôte:port",
    namePlaceholder: "DOMAINE\\utilisateur@hôte",
    domain: "Domaine (facultatif)",
    resolution: "Résolution",
    fit: "Ajuster au volet",
    fixed: "Taille fixe",
    width: "Largeur",
    height: "Hauteur",
    scale: "Mise à l'échelle",
    scaleAuto: "Suivre l'écran",
    performance: "Profil de performances",
    performanceAuto: "Automatique",
    performanceLan: "Réseau local (LAN)",
    performanceBroadband: "Haut débit",
    performanceLow: "Faible bande passante",
    adminSession: "Se connecter à la session d'administration (console)",
    clipboard: "Partager le presse-papiers",
    allowNonNla: "Autoriser les connexions sans authentification au niveau du réseau (NLA)",
    nonNlaWarning: "Le mot de passe est saisi sur l'écran de connexion distant ; le serveur le voit avant de vous authentifier.",
    gateway: "Passerelle Bureau à distance (client natif uniquement)",
    gatewayUser: "Nom d'utilisateur de la passerelle",
    passwordNote: "Le mot de passe n'est jamais enregistré avec la session : il est demandé à la connexion.",
    addressInvalid: "Saisissez l'adresse sous la forme [DOMAINE\\]utilisateur@hôte[:port]",
    controlCharacters: "Les champs ne peuvent pas contenir de caractères de contrôle, comme des tabulations ou des sauts de ligne",
    invalidValue: "Un paramètre a une valeur que cette version ne peut pas enregistrer",
    usernameBackslash: "Le nom d'utilisateur ne peut pas contenir \\ : saisissez le domaine dans le champ Domaine",
    domainInvalid: "Le domaine ne peut contenir ni \\ ni @",
    sizeRange: "La largeur et la hauteur doivent être des nombres entiers compris entre {min} et {max}",
  },
  quickConnect: {
    protocol: "Protocole",
    title: "Session RDP",
    address: "Adresse",
    addressPlaceholder: "DOMAINE\\utilisateur@hôte:port",
  },
  import: {
    skippedInvalid: "Sessions RDP dont l'adresse, le port ou le nom d'utilisateur n'est pas valide",
  },
  palette: {
    newConnection: "Nouvelle connexion RDP",
  },
};
