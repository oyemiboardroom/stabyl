import {
  RiAddLine,
  RiAlertFill,
  RiAlertLine,
  RiArrowDownSLine,
  RiArrowLeftLine,
  RiArrowLeftRightFill,
  RiArrowLeftRightLine,
  RiArrowRightLine,
  RiArrowRightSLine,
  RiBarChartBoxFill,
  RiBarChartBoxLine,
  RiCheckFill,
  RiCheckboxCircleFill,
  RiCheckboxCircleLine,
  RiCloseCircleFill,
  RiCloseCircleLine,
  RiCloseFill,
  RiDeleteBinLine,
  RiDownload2Line,
  RiDraftFill,
  RiDraftLine,
  RiFileCopyLine,
  RiFileTextFill,
  RiFileTextLine,
  RiForbidFill,
  RiForbidLine,
  RiGitMergeFill,
  RiGitMergeLine,
  RiGroup2Fill,
  RiGroup2Line,
  RiHome6Fill,
  RiHome6Line,
  RiHourglassFill,
  RiHourglassLine,
  RiInformationFill,
  RiInformationLine,
  RiKey2Fill,
  RiKey2Line,
  RiLinksFill,
  RiLinksLine,
  RiListCheck3,
  RiListSettingsFill,
  RiListSettingsLine,
  RiLogoutBoxLine,
  RiMenuLine,
  RiPencilLine,
  RiReceiptFill,
  RiReceiptLine,
  RiShieldCheckFill,
  RiShieldCheckLine,
  RiStickyNoteFill,
  RiStickyNoteLine,
  RiStockFill,
  RiStockLine,
  RiSwap2Fill,
  RiSwap2Line,
  RiTerminalBoxFill,
  RiTerminalBoxLine,
  RiUserSettingsFill,
  RiUserSettingsLine,
  RiWalletFill,
  RiWalletLine,
  RiSettings3Fill,
  RiSettings3Line,
} from "@remixicon/react";

const Ri = { RiAddLine, RiAlertFill, RiAlertLine, RiArrowDownSLine, RiArrowLeftLine, RiArrowLeftRightFill, RiArrowLeftRightLine, RiArrowRightLine, RiArrowRightSLine, RiBarChartBoxFill, RiBarChartBoxLine, RiCheckFill, RiCheckboxCircleFill, RiCheckboxCircleLine, RiCloseCircleFill, RiCloseCircleLine, RiCloseFill, RiDeleteBinLine, RiDownload2Line, RiDraftFill, RiDraftLine, RiFileCopyLine, RiFileTextFill, RiFileTextLine, RiForbidFill, RiForbidLine, RiGitMergeFill, RiGitMergeLine, RiGroup2Fill, RiGroup2Line, RiHome6Fill, RiHome6Line, RiHourglassFill, RiHourglassLine, RiInformationFill, RiInformationLine, RiKey2Fill, RiKey2Line, RiLinksFill, RiLinksLine, RiListCheck3, RiListSettingsFill, RiListSettingsLine, RiLogoutBoxLine, RiMenuLine, RiPencilLine, RiReceiptFill, RiReceiptLine, RiShieldCheckFill, RiShieldCheckLine, RiStickyNoteFill, RiStickyNoteLine, RiStockFill, RiStockLine, RiSwap2Fill, RiSwap2Line, RiTerminalBoxFill, RiTerminalBoxLine, RiUserSettingsFill, RiUserSettingsLine, RiWalletFill, RiWalletLine, RiSettings3Fill, RiSettings3Line };

// Stabyl DS icon names -> Remix Icon glyphs, as listed in the DS icons.json (Remix Icon 4.9.x).
// Line is the default; Fill marks the selected state (active nav item, selected tab).
// Names marked "console" are not in the DS set yet and use the nearest Remix glyph.
const NAMES = {
  activities: ["RiStockLine", "RiStockFill"],
  add: ["RiAddLine", "RiAddLine"],
  alert: ["RiAlertLine", "RiAlertFill"],
  "arrow-left": ["RiArrowLeftLine"],
  "arrow-right": ["RiArrowRightLine"],
  check: ["RiCheckFill"],
  "checkbox-circle": ["RiCheckboxCircleLine", "RiCheckboxCircleFill"],
  "chevron-down": ["RiArrowDownSLine"],
  "chevron-right": ["RiArrowRightSLine"],
  close: ["RiCloseFill"],
  config: ["RiListSettingsLine", "RiListSettingsFill"],
  copy: ["RiFileCopyLine"],
  document: ["RiFileTextLine", "RiFileTextFill"],
  download: ["RiDownload2Line"],
  edit: ["RiPencilLine"],
  fee: ["RiReceiptLine", "RiReceiptFill"],
  home: ["RiHome6Line", "RiHome6Fill"],
  "hour-glass": ["RiHourglassLine", "RiHourglassFill"],
  info: ["RiInformationLine", "RiInformationFill"],
  logout: ["RiLogoutBoxLine"],
  key: ["RiKey2Line", "RiKey2Fill"],
  menu: ["RiMenuLine"],
  reports: ["RiBarChartBoxLine", "RiBarChartBoxFill"],
  settings: ["RiSettings3Line", "RiSettings3Fill"],
  "setup-guide": ["RiListCheck3"],
  swap: ["RiArrowLeftRightLine", "RiArrowLeftRightFill"],
  terminal: ["RiTerminalBoxLine", "RiTerminalBoxFill"],
  trade: ["RiSwap2Line", "RiSwap2Fill"],
  trash: ["RiDeleteBinLine"],
  users: ["RiGroup2Line", "RiGroup2Fill"],
  wallet: ["RiWalletLine", "RiWalletFill"],
  // console
  "close-circle": ["RiCloseCircleLine", "RiCloseCircleFill"],
  draft: ["RiDraftLine", "RiDraftFill"],
  forbid: ["RiForbidLine", "RiForbidFill"],
  links: ["RiLinksLine", "RiLinksFill"],
  merge: ["RiGitMergeLine", "RiGitMergeFill"],
  note: ["RiStickyNoteLine", "RiStickyNoteFill"],
  "shield-check": ["RiShieldCheckLine", "RiShieldCheckFill"],
  "user-settings": ["RiUserSettingsLine", "RiUserSettingsFill"],
};

export const ICON_NAMES = Object.keys(NAMES);

export function Icon({ name, variant = "line", size = 16, title, className, ...props }) {
  const [line, fill] = NAMES[name] || NAMES.info;
  const Glyph = Ri[(variant === "fill" && fill) || line];
  return (
    <Glyph
      size={size}
      className={className}
      aria-hidden={title ? undefined : true}
      role={title ? "img" : undefined}
      aria-label={title}
      focusable="false"
      {...props}
    />
  );
}

export default Icon;
