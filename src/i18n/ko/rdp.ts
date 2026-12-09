import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Korean. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "원격 데스크톱에서는 사용할 수 없습니다",
  view: {
    label: "원격 데스크톱 {address}",
    notYet: "이 버전에서는 아직 원격 데스크톱 연결을 사용할 수 없습니다.",
  },
  form: {
    host: "원격 호스트",
    hostPlaceholder: "호스트 또는 도메인\\사용자@호스트:포트",
    namePlaceholder: "도메인\\사용자@호스트",
    domain: "도메인(선택 사항)",
    resolution: "해상도",
    fit: "창에 맞추기",
    fixed: "고정 크기",
    width: "너비",
    height: "높이",
    scale: "배율",
    scaleAuto: "화면에 맞추기",
    performance: "성능 프로필",
    performanceAuto: "자동",
    performanceLan: "LAN",
    performanceBroadband: "광대역",
    performanceLow: "저대역폭",
    adminSession: "관리자(콘솔) 세션에 연결",
    clipboard: "클립보드 공유",
    allowNonNla: "네트워크 수준 인증(NLA) 없이 로그인 허용",
    nonNlaWarning: "암호를 원격 로그인 화면에 입력하므로, 서버가 사용자를 인증하기 전에 암호를 볼 수 있습니다.",
    gateway: "RD 게이트웨이(기본 클라이언트 전용)",
    gatewayUser: "게이트웨이 사용자 이름",
    passwordNote: "암호는 세션과 함께 저장되지 않으며, 연결할 때 입력을 요청합니다.",
    addressInvalid: "주소를 [도메인\\]사용자@호스트[:포트] 형식으로 입력하세요",
    controlCharacters: "필드에는 탭이나 줄 바꿈 같은 제어 문자를 넣을 수 없습니다",
    invalidValue: "이 버전에서 저장할 수 없는 값이 설정에 있습니다",
    usernameBackslash: "사용자 이름에는 \\를 넣을 수 없습니다. 도메인은 도메인 필드에 입력하세요",
    domainInvalid: "도메인에는 \\나 @를 넣을 수 없습니다",
    sizeRange: "너비와 높이는 {min}에서 {max} 사이의 정수여야 합니다",
  },
  quickConnect: {
    protocol: "프로토콜",
    title: "RDP 세션",
    address: "주소",
    addressPlaceholder: "도메인\\사용자@호스트:포트",
  },
  import: {
    skippedInvalid: "주소, 포트 또는 사용자 이름이 잘못된 RDP 세션",
  },
  palette: {
    newConnection: "새 RDP 연결",
  },
};
