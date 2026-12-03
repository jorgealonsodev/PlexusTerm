import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "팝업 터미널: {name}",
  shell: "셸",
  close: "팝업 터미널 닫기",
  hideHint: "{shortcut}(으)로 숨기기",
  exited: "코드 {code}(으)로 종료됨",
  paletteItem: "팝업: {name}",
  settings: {
    group: "팝업 명령",
    help: "lazygit이나 htop처럼 현재 탭의 창 구성을 바꾸지 않고 그 위의 터미널에서 열리는 명령입니다. 각 명령은 이 컴퓨터에서, 활성 로컬 터미널의 폴더(없으면 시작 폴더)에서 명령 팔레트(팝업: 이름)와 단축키로 실행됩니다. 명령이 끝나면 팝업이 닫히고, 실패한 명령은 이유를 보여 주기 위해 열린 채로 남습니다.",
    name: "팝업 명령 {n}의 이름",
    namePlaceholder: "lazygit",
    command: "팝업 명령 {n}의 명령줄",
    commandPlaceholder: "lazygit",
    shortcut: "팝업 명령 {n}의 단축키",
    clearShortcut: "팝업 명령 {n}의 단축키 제거",
    remove: "팝업 명령 {n} 제거",
    add: "팝업 명령 추가",
    invalidName: "1~{max}자의 이름을 입력하세요.",
    invalidCommand: "명령은 {max}자 이내의 한 줄로 작성하세요.",
    shortcutHelp: "팝업 셸 단축키는 무엇을 실행 중이든 팝업을 숨기고 다시 표시합니다. 숨겨진 동안에도 계속 실행됩니다. 명령 자체의 단축키는 해당 팝업에 같은 동작을 하며 다른 팝업을 대체합니다. 팝업은 한 번에 하나만 열립니다.",
  },
};
