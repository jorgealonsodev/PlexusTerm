import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "Terminal flutuante: {name}",
  shell: "Shell",
  close: "Fechar o terminal flutuante",
  hideHint: "{shortcut} o oculta",
  exited: "Encerrado com o código {code}",
  paletteItem: "Flutuante: {name}",
  settings: {
    group: "Comandos flutuantes",
    help: "Comandos que abrem em um terminal sobre a aba atual sem mudar seus painéis, como lazygit ou htop. Cada um roda neste computador, na pasta do terminal local ativo (senão, na pasta inicial), pela paleta de comandos (Flutuante: nome) e pelo seu atalho. O terminal flutuante fecha quando o comando termina; um comando que falha continua aberto para mostrar o motivo.",
    name: "Nome do comando flutuante {n}",
    namePlaceholder: "lazygit",
    command: "Linha de comando do comando flutuante {n}",
    commandPlaceholder: "lazygit",
    shortcut: "Atalho do comando flutuante {n}",
    clearShortcut: "Remover o atalho do comando flutuante {n}",
    remove: "Remover o comando flutuante {n}",
    add: "Adicionar comando flutuante",
    invalidName: "Dê um nome de 1 a {max} caracteres.",
    invalidCommand: "Escreva o comando em uma única linha, com até {max} caracteres.",
    shortcutHelp: "O atalho do Shell flutuante oculta o terminal flutuante e o mostra de novo, seja o que for que esteja rodando: oculto, ele continua rodando. O atalho próprio de um comando faz o mesmo com o seu terminal e substitui outro. Só um terminal flutuante fica aberto por vez.",
  },
};
