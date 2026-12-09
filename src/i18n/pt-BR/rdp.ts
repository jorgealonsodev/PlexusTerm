import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Brazilian Portuguese. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "Não disponível para áreas de trabalho remotas",
  view: {
    label: "Área de trabalho remota {address}",
    notYet: "As conexões de área de trabalho remota ainda não estão disponíveis nesta versão.",
  },
  form: {
    host: "Host remoto",
    hostPlaceholder: "host ou DOMÍNIO\\usuário@host:porta",
    namePlaceholder: "DOMÍNIO\\usuário@host",
    domain: "Domínio (opcional)",
    resolution: "Resolução",
    fit: "Ajustar ao painel",
    fixed: "Tamanho fixo",
    width: "Largura",
    height: "Altura",
    scale: "Escala",
    scaleAuto: "Acompanhar a tela",
    performance: "Perfil de desempenho",
    performanceAuto: "Automático",
    performanceLan: "Rede local (LAN)",
    performanceBroadband: "Banda larga",
    performanceLow: "Baixa largura de banda",
    adminSession: "Conectar à sessão de administração (console)",
    clipboard: "Compartilhar a área de transferência",
    allowNonNla: "Permitir logins sem autenticação no nível da rede (NLA)",
    nonNlaWarning: "A senha é digitada na tela de login remota; o servidor a vê antes de autenticar você.",
    gateway: "Gateway de Área de Trabalho Remota (somente cliente nativo)",
    gatewayUser: "Usuário do gateway",
    passwordNote: "A senha nunca é salva com a sessão: ela é pedida ao conectar.",
    addressInvalid: "Escreva o endereço como [DOMÍNIO\\]usuário@host[:porta]",
    controlCharacters: "Os campos não podem conter caracteres de controle, como tabulações ou quebras de linha",
    invalidValue: "Uma configuração tem um valor que esta versão não pode salvar",
    usernameBackslash: "O nome de usuário não pode conter \\: escreva o domínio no campo Domínio",
    domainInvalid: "O domínio não pode conter \\ nem @",
    sizeRange: "A largura e a altura devem ser números inteiros de {min} a {max}",
  },
  quickConnect: {
    protocol: "Protocolo",
    title: "Sessão RDP",
    address: "Endereço",
    addressPlaceholder: "DOMÍNIO\\usuário@host:porta",
  },
  import: {
    skippedInvalid: "Sessões RDP com endereço, porta ou nome de usuário inválido",
  },
  palette: {
    newConnection: "Nova conexão RDP",
  },
};
