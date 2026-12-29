; Additions to the electron-builder NSIS installer (nsis.include in electron-builder.config.js).
;
; 1. Writes the "Open with" registry entries (openWith.nsh).
; 3. Update mode: the app starts the installer with `--updated /currentuser` (or `/allusers`) to
; install an update when it quits. The installer then asks nothing: no language, licence or
; finish page, only the progress page, and it closes by itself.
; 2. Removes the Tauri install of the user. Without this, Windows lists the app twice and the
; Start menu has two entries, because the Electron app installs to a different folder
; (%LOCALAPPDATA%\Programs\<Product name>, or Program Files for all users).
;
; The Tauri install of a user:
;   Folder:        %LOCALAPPDATA%\<Product name>   (<Product name>.exe, phnode.exe, uninstall.exe, src-node\)
;   Install key:   HKCU\Software\phcode\<Product name>   (default) = the folder
;   Uninstall key: HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<Product name>
;   Start menu:    <Product name>\<Product name>.lnk, and a desktop shortcut
;
; The app data of the user (%LOCALAPPDATA%\<bundle id>, %APPDATA%\<Product name>) is not touched:
; the Tauri uninstaller keeps it in silent mode, and the Electron app uses the same folders.

!define PHOENIX_TAURI_INSTALL_KEY "Software\phcode\${PRODUCT_NAME}"
!define PHOENIX_TAURI_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT_NAME}"

!include "${__FILEDIR__}\openWith.nsh"

; Runs in the uninstaller, also when an update removes the version before it.
!macro customUnInstall
  !insertmacro PhoenixRemoveOpenWith
  ; Removes the install folder itself. The uninstaller has removed all that is in it by now, but
  ; not the folder: it is the working folder of the uninstaller (un.onInit sets it), and Windows
  ; does not remove the working folder of a running program. RMDir without /r removes the folder
  ; only when it is empty. Not in an update, where the new version installs into the same folder.
  ${IfNot} ${isUpdated}
    SetOutPath "$TEMP"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER

  ; The lines of text that we show above the progress bar, in the languages of the installer:
  ; $(phoenixText_closing) and so on. Written by electron-builder.config.js from installerStrings.json.
  !include "${__FILEDIR__}\installerStrings.generated.nsh"

  ; Turns the progress bar of the install page into a bar that moves without a percentage
  ; (_ON = 1), or back into the normal bar (_ON = 0). Does nothing in a silent install.
  ; 1004 is the progress bar of the NSIS install page, 0x08 is PBS_MARQUEE, 0x40A is PBM_SETMARQUEE.
  !macro PhoenixSetProgressBarMoving _ON
    ${IfNot} ${Silent}
      Push $0
      Push $1
      Push $2
      FindWindow $0 "#32770" "" $HWNDPARENT
      GetDlgItem $1 $0 1004
      ${If} $1 != 0
        System::Call 'user32::GetWindowLong(p r1, i -16) i .r2'
        !if "${_ON}" == "1"
          IntOp $2 $2 | 0x08
          System::Call 'user32::SetWindowLong(p r1, i -16, i r2)'
          SendMessage $1 0x40A 1 30
        !else
          SendMessage $1 0x40A 0 0
          IntOp $2 $2 & 0xFFFFFFF7
          System::Call 'user32::SetWindowLong(p r1, i -16, i r2)'
        !endif
      ${EndIf}
      Pop $2
      Pop $1
      Pop $0
    ${EndIf}
  !macroend

  ; Runs at the end of the install step.
  !macro customInstall
    ${IfNot} ${Silent}
      SetDetailsPrint textonly
    ${EndIf}
    !insertmacro PhoenixSetProgressBarMoving 0
    DetailPrint "$(phoenixText_registering)"
    !insertmacro PhoenixWriteOpenWith
    DetailPrint "$(phoenixText_finishing)"
    ; keep this line for the rest of the install step
    ${IfNot} ${Silent}
      SetDetailsPrint none
    ${EndIf}
  !macroend

  ; This file is read before the electron-builder scripts. What is in this macro is put after
  ; their declarations.
  !macro customHeader
    ; "1" while the installer is made silent to keep the language dialog away, see preInit
    Var PhoenixUpdateMode

    ; needed by _CHECK_APP_RUNNING. electron-builder leaves them out when customCheckAppRunning is set.
    !include "getProcessInfo.nsh"
    Var pid

    ; Runs the uninstaller of the Tauri install of this user, if there is one. In silent mode it
    ; closes the app, removes its files, shortcuts and registry entries, and keeps the app data.
    Function PhoenixUninstallTauri
      ReadRegStr $R8 HKCU "${PHOENIX_TAURI_INSTALL_KEY}" ""
      ${If} $R8 == ""
        StrCpy $R8 "$LOCALAPPDATA\${PRODUCT_NAME}"
      ${EndIf}
      ; Only the Tauri installer writes uninstall.exe. Ours is "Uninstall <Product name>.exe".
      ${If} ${FileExists} "$R8\uninstall.exe"
        DetailPrint "$(phoenixText_removing)"
        ; _?= makes the uninstaller run in place, so that ExecWait waits for it
        ExecWait '"$R8\uninstall.exe" /S _?=$R8'
        ; run in place, it cannot delete itself and its folder
        Delete "$R8\uninstall.exe"
        RMDir "$R8"
        ; in case the uninstaller did not get to the end
        DeleteRegKey HKCU "${PHOENIX_TAURI_UNINSTALL_KEY}"
        DeleteRegKey HKCU "${PHOENIX_TAURI_INSTALL_KEY}"
        DeleteRegKey /ifempty HKCU "Software\phcode"
      ${EndIf}
    FunctionEnd
  !macroend

  ; Runs first in the installer, before the language dialog.
  !macro preInit
    ; Update mode: the language dialog is not shown in a silent installer, so be silent until
    ; customInit. The installer then uses the language of Windows.
    ${If} ${isUpdated}
    ${AndIfNot} ${Silent}
      StrCpy $PhoenixUpdateMode "1"
      SetSilent silent
    ${EndIf}
  !macroend

  ; The last page. As the page of electron-builder (run the app when the installer closes), but
  ; not shown in update mode: the installer then closes after the progress page.
  !macro customFinishPage
    Function PhoenixStartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    Function PhoenixSkipFinishPageInUpdate
      ${If} ${isUpdated}
        Abort
      ${EndIf}
    FunctionEnd

    !define MUI_PAGE_CUSTOMFUNCTION_PRE PhoenixSkipFinishPageInUpdate
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "PhoenixStartApp"
    !insertmacro MUI_PAGE_FINISH
  !macroend

  ; Runs at the start of the installer, after the language dialog.
  !macro customInit
    ${If} $PhoenixUpdateMode == "1"
      SetSilent normal
    ${EndIf}
    ; The elevated copy of the installer that does an install for all users. It does not run the
    ; check for the running app below, and it can be a different (administrator) user: remove the
    ; Tauri install as the user who started the installer.
    ${If} ${UAC_IsInnerInstance}
    ${AndIf} ${UAC_IsAdmin}
      !insertmacro UAC_AsUser_Call Function PhoenixUninstallTauri ${UAC_SYNCREGISTERS}
    ${EndIf}
  !macroend

  ; Runs in the install step, before the files are copied. Not run in the elevated copy.
  !macro customCheckAppRunning
    ; electron-builder turns the status text off for the install step, so the user only sees a
    ; progress bar. Turn the line of text above the bar on again for the steps that we name.
    ${IfNot} ${Silent}
      SetDetailsPrint textonly
    ${EndIf}
    DetailPrint "$(phoenixText_closing)"
    ; Update mode: the app started this installer as it was quitting. Give it up to 15 seconds
    ; to save its state and exit by itself, before _CHECK_APP_RUNNING closes what is left.
    ${If} ${isUpdated}
      StrCpy $R1 0
      ${Do}
        !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
        ${If} $R0 != 0
          ${ExitDo}
        ${EndIf}
        Sleep 500
        IntOp $R1 $R1 + 1
      ${LoopUntil} $R1 >= 30
    ${EndIf}
    !insertmacro _CHECK_APP_RUNNING
    DetailPrint "$(phoenixText_checking)"
    Call PhoenixUninstallTauri
    ; The files are unpacked as one step, which takes most of the time. This text stays until then.
    DetailPrint "$(phoenixText_installing)"
    ; electron-builder unpacks the app with a plugin that does not move the progress bar, so the
    ; bar would stand still at a few percent and then jump to the end. Show a moving bar
    ; without a percentage for that time. customInstall puts the normal bar back.
    !insertmacro PhoenixSetProgressBarMoving 1
    ; With the text on, NSIS prints what it does over our line within a second: the command line
    ; of the old uninstaller, "Output folder: <temp folder>", "Copy to <folder>". Turn the text
    ; off again, so that our line stays until customInstall.
    ${IfNot} ${Silent}
      SetDetailsPrint none
    ${EndIf}
  !macroend

!endif
