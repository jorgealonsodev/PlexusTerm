import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "Terminal contextuel : {name}",
  shell: "Shell",
  close: "Fermer le terminal contextuel",
  hideHint: "{shortcut} le masque",
  exited: "Terminé avec le code {code}",
  paletteItem: "Contextuel : {name}",
  settings: {
    group: "Commandes contextuelles",
    help: "Des commandes qui s'ouvrent dans un terminal par-dessus l'onglet actuel sans modifier ses volets, comme lazygit ou htop. Chacune s'exécute sur cet ordinateur, dans le dossier du terminal local actif (sinon le dossier de départ), depuis la palette de commandes (Contextuel : nom) et avec son raccourci. Le terminal contextuel se ferme quand la commande se termine ; une commande qui échoue reste ouverte pour montrer pourquoi.",
    name: "Nom de la commande contextuelle {n}",
    namePlaceholder: "lazygit",
    command: "Ligne de commande de la commande contextuelle {n}",
    commandPlaceholder: "lazygit",
    shortcut: "Raccourci de la commande contextuelle {n}",
    clearShortcut: "Retirer le raccourci de la commande contextuelle {n}",
    remove: "Supprimer la commande contextuelle {n}",
    add: "Ajouter une commande contextuelle",
    invalidName: "Donnez-lui un nom de 1 à {max} caractères.",
    invalidCommand: "Écrivez la commande sur une seule ligne, {max} caractères au plus.",
    shortcutHelp: "Le raccourci du shell contextuel masque le terminal contextuel et l'affiche à nouveau, quoi qu'il exécute : masqué, il continue de tourner. Le raccourci propre à une commande fait de même pour son terminal et en remplace un autre. Un seul terminal contextuel est ouvert à la fois.",
  },
};
