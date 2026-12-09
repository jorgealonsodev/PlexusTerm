import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Hindi. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "रिमोट डेस्कटॉप के लिए उपलब्ध नहीं",
  view: {
    label: "रिमोट डेस्कटॉप {address}",
    notYet: "इस संस्करण में रिमोट डेस्कटॉप कनेक्शन अभी उपलब्ध नहीं हैं।",
  },
  form: {
    host: "रिमोट होस्ट",
    hostPlaceholder: "होस्ट या डोमेन\\उपयोगकर्ता@होस्ट:पोर्ट",
    namePlaceholder: "डोमेन\\उपयोगकर्ता@होस्ट",
    domain: "डोमेन (वैकल्पिक)",
    resolution: "रिज़ॉल्यूशन",
    fit: "पेन के अनुसार",
    fixed: "निश्चित आकार",
    width: "चौड़ाई",
    height: "ऊंचाई",
    scale: "स्केल",
    scaleAuto: "स्क्रीन के अनुसार",
    performance: "परफ़ॉर्मेंस प्रोफ़ाइल",
    performanceAuto: "स्वचालित",
    performanceLan: "LAN",
    performanceBroadband: "ब्रॉडबैंड",
    performanceLow: "कम बैंडविड्थ",
    adminSession: "एडमिन (कंसोल) सेशन से कनेक्ट करें",
    clipboard: "क्लिपबोर्ड साझा करें",
    allowNonNla: "नेटवर्क लेवल ऑथेंटिकेशन (NLA) के बिना लॉगिन की अनुमति दें",
    nonNlaWarning: "पासवर्ड रिमोट लॉगिन स्क्रीन पर टाइप किया जाता है; सर्वर आपको प्रमाणित करने से पहले उसे देख लेता है।",
    gateway: "RD गेटवे (केवल नेटिव क्लाइंट)",
    gatewayUser: "गेटवे उपयोगकर्ता नाम",
    passwordNote: "पासवर्ड कभी सेशन के साथ सहेजा नहीं जाता: कनेक्ट करते समय पूछा जाता है।",
    addressInvalid: "पता [डोमेन\\]उपयोगकर्ता@होस्ट[:पोर्ट] के रूप में लिखें",
    controlCharacters: "फ़ील्ड में टैब या लाइन ब्रेक जैसे कंट्रोल कैरेक्टर नहीं हो सकते",
    invalidValue: "किसी सेटिंग में ऐसा मान है जिसे यह संस्करण सहेज नहीं सकता",
    usernameBackslash: "उपयोगकर्ता नाम में \\ नहीं हो सकता: डोमेन को डोमेन फ़ील्ड में लिखें",
    domainInvalid: "डोमेन में \\ या @ नहीं हो सकता",
    sizeRange: "चौड़ाई और ऊंचाई {min} से {max} तक की पूर्ण संख्याएं होनी चाहिए",
  },
  quickConnect: {
    protocol: "प्रोटोकॉल",
    title: "RDP सेशन",
    address: "पता",
    addressPlaceholder: "डोमेन\\उपयोगकर्ता@होस्ट:पोर्ट",
  },
  import: {
    skippedInvalid: "अमान्य पते, पोर्ट या उपयोगकर्ता नाम वाले RDP सेशन",
  },
  palette: {
    newConnection: "नया RDP कनेक्शन",
  },
};
