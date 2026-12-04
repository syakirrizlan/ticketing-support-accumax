; Windows installer for the Accumax Support Desk desktop app.
; Installs for the signed-in Windows user only, so no administrator rights are needed.
Unicode true
!include "MUI2.nsh"

!define APP "Accumax Support Desk"
!define EXE "Accumax Support Desk.exe"
; The app was first released as "Remote Support Desk"; installing replaces that copy.
!define OLD_APP "Remote Support Desk"
!define OLD_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\RemoteSupportDesk"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\AccumaxSupportDesk"

Name "${APP}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APP}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ManifestDPIAware true

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" ""

!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Open ${APP}"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "Install"
  ; An open copy would lock its files, so close it before updating.
  nsExec::Exec 'taskkill /F /IM "${EXE}"'
  Pop $0
  nsExec::Exec 'taskkill /F /IM "${OLD_APP}.exe"'
  Pop $0
  Sleep 500
  Delete "$DESKTOP\${OLD_APP}.lnk"
  Delete "$SMPROGRAMS\${OLD_APP}.lnk"
  RMDir /r "$LOCALAPPDATA\Programs\${OLD_APP}"
  DeleteRegKey HKCU "${OLD_UNINST_KEY}"
  RMDir /r "$INSTDIR"
  SetOutPath "$INSTDIR"
  File /r "${SRC}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\${EXE}"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}"

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /F /IM "${EXE}"'
  Pop $0
  Sleep 500
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
