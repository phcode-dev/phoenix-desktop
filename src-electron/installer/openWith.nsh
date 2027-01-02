; "Open with" entries of the Windows installer: the file types that Phoenix Code opens, the
; "Open with Phoenix Code" entry in the menu of these files, and "Open as Phoenix Code project" in
; the menu of a folder. The same entries as the Tauri installer wrote (SetupPhcode and
; un.CleanPhcode in src-tauri/src/bundle/windows/nsis/installer.nsi on the `tauri` branch), with two differences:
;   - They are written for the kind of install (SHELL_CONTEXT): the current user, or all users.
;   - The uninstaller leaves a file type alone if another app has taken it since.
; Explorer starts the exe with the file as an argument. The app reads it at start (get-cli-args)
; or gets it from the running app (second-instance).
;
; Included by installer.nsh. To add a file type, add a line to PhoenixForEachFileType.

; Calls the macro _MACRO with (extension, registry type name, description) for each file type.
!macro PhoenixForEachFileType _MACRO
  !insertmacro ${_MACRO} "asax" "phcodeASAX" "ASAX file"
  !insertmacro ${_MACRO} "ashx" "phcodeASHX" "ASHX file"
  !insertmacro ${_MACRO} "aspx" "phcodeASPX" "ASPX file"
  !insertmacro ${_MACRO} "atom" "phcodeATOM" "ATOM file"
  !insertmacro ${_MACRO} "cf" "phcodeCF" "CF file"
  !insertmacro ${_MACRO} "cfc" "phcodeCFC" "CFC file"
  !insertmacro ${_MACRO} "cfm" "phcodeCFM" "CFM file"
  !insertmacro ${_MACRO} "cfm1" "phcodeCFM1" "CFM1 file"
  !insertmacro ${_MACRO} "clj" "phcodeCLJ" "CLJ file"
  !insertmacro ${_MACRO} "coffee" "phcodeCOFFEE" "COFFEE file"
  !insertmacro ${_MACRO} "cshtml" "phcodeCSHTML" "CSHTML file"
  !insertmacro ${_MACRO} "cson" "phcodeCSON" "CSON file"
  !insertmacro ${_MACRO} "css" "phcodeCSS" "CSS file"
  !insertmacro ${_MACRO} "ctp" "phcodeCTP" "CTP file"
  !insertmacro ${_MACRO} "dhtml" "phcodeDHTML" "DHTML file"
  !insertmacro ${_MACRO} "diff" "phcodeDIFF" "DIFF file"
  !insertmacro ${_MACRO} "ejs" "phcodeEJS" "EJS file"
  !insertmacro ${_MACRO} "handlebars" "phcodeHANDLEBARS" "HANDLEBARS file"
  !insertmacro ${_MACRO} "hbs" "phcodeHBS" "HBS file"
  !insertmacro ${_MACRO} "htm" "phcodeHTM" "HTM file"
  !insertmacro ${_MACRO} "html" "phcodeHTML" "HTML file"
  !insertmacro ${_MACRO} "hx" "phcodeHX" "HX file"
  !insertmacro ${_MACRO} "js" "phcodeJS" "JS file"
  !insertmacro ${_MACRO} "json" "phcodeJSON" "JSON file"
  !insertmacro ${_MACRO} "jsp" "phcodeJSP" "JSP file"
  !insertmacro ${_MACRO} "jsx" "phcodeJSX" "JSX file"
  !insertmacro ${_MACRO} "kit" "phcodeKIT" "KIT file"
  !insertmacro ${_MACRO} "less" "phcodeLESS" "LESS file"
  !insertmacro ${_MACRO} "markdown" "phcodeMARKDOWN" "MARKDOWN file"
  !insertmacro ${_MACRO} "mathml" "phcodeMATHML" "MATHML file"
  !insertmacro ${_MACRO} "md" "phcodeMD" "MD file"
  !insertmacro ${_MACRO} "patch" "phcodePATCH" "PATCH file"
  !insertmacro ${_MACRO} "php" "phcodePHP" "PHP file"
  !insertmacro ${_MACRO} "php3" "phcodePHP3" "PHP3 file"
  !insertmacro ${_MACRO} "php4" "phcodePHP4" "PHP4 file"
  !insertmacro ${_MACRO} "php5" "phcodePHP5" "PHP5 file"
  !insertmacro ${_MACRO} "phtm" "phcodePHTM" "PHTM file"
  !insertmacro ${_MACRO} "phtml" "phcodePHTML" "PHTML file"
  !insertmacro ${_MACRO} "rdf" "phcodeRDF" "RDF file"
  !insertmacro ${_MACRO} "rss" "phcodeRSS" "RSS file"
  !insertmacro ${_MACRO} "sass" "phcodeSASS" "SASS file"
  !insertmacro ${_MACRO} "scss" "phcodeSCSS" "SCSS file"
  !insertmacro ${_MACRO} "shtm" "phcodeSHTM" "SHTM file"
  !insertmacro ${_MACRO} "shtml" "phcodeSHTML" "SHTML file"
  !insertmacro ${_MACRO} "sql" "phcodeSQL" "SQL file"
  !insertmacro ${_MACRO} "svg" "phcodeSVG" "SVG file"
  !insertmacro ${_MACRO} "tpl" "phcodeTPL" "TPL file"
  !insertmacro ${_MACRO} "twig" "phcodeTWIG" "TWIG file"
  !insertmacro ${_MACRO} "wsgi" "phcodeWSGI" "WSGI file"
  !insertmacro ${_MACRO} "xbl" "phcodeXBL" "XBL file"
  !insertmacro ${_MACRO} "xht" "phcodeXHT" "XHT file"
  !insertmacro ${_MACRO} "xhtml" "phcodeXHTML" "XHTML file"
  !insertmacro ${_MACRO} "xml" "phcodeXML" "XML file"
  !insertmacro ${_MACRO} "xslt" "phcodeXSLT" "XSLT file"
  !insertmacro ${_MACRO} "xul" "phcodeXUL" "XUL file"
  !insertmacro ${_MACRO} "yaml" "phcodeYAML" "YAML file"
  !insertmacro ${_MACRO} "yml" "phcodeYML" "YML file"
  !insertmacro ${_MACRO} "ts" "phcodeTS" "TS file"
  !insertmacro ${_MACRO} "tsx" "phcodeTSX" "TSX file"
!macroend

!define PHOENIX_CLASSES "Software\Classes"

!macro PhoenixRegisterFileType _EXT _TYPE _DESCRIPTION
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\.${_EXT}" "" "${_TYPE}"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}" "" "${_DESCRIPTION}"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}\shell\phcode" "" "Open with ${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}\shell\phcode" "Icon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}\shell\phcode\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro PhoenixUnregisterFileType _EXT _TYPE _DESCRIPTION
  ; the extension is ours only while it still names our type
  ReadRegStr $R7 SHELL_CONTEXT "${PHOENIX_CLASSES}\.${_EXT}" ""
  ${If} $R7 == "${_TYPE}"
    DeleteRegValue SHELL_CONTEXT "${PHOENIX_CLASSES}\.${_EXT}" ""
    DeleteRegKey /ifempty SHELL_CONTEXT "${PHOENIX_CLASSES}\.${_EXT}"
  ${EndIf}
  DeleteRegKey SHELL_CONTEXT "${PHOENIX_CLASSES}\${_TYPE}"
!macroend

; Tells Explorer that the file types changed (SHCNE_ASSOCCHANGED).
!macro PhoenixNotifyShell
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro PhoenixWriteOpenWith
  !insertmacro PhoenixForEachFileType PhoenixRegisterFileType
  ; a folder, and the empty area inside a folder
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\shell\phcode" "" "Open as ${PRODUCT_NAME} project"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\shell\phcode" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\shell\phcode\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\background\shell\phcode" "" "Open as ${PRODUCT_NAME} project"
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\background\shell\phcode" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\background\shell\phcode\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%V"'
  !insertmacro PhoenixNotifyShell
!macroend

!macro PhoenixRemoveOpenWith
  !insertmacro PhoenixForEachFileType PhoenixUnregisterFileType
  DeleteRegKey SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\shell\phcode"
  DeleteRegKey SHELL_CONTEXT "${PHOENIX_CLASSES}\Directory\background\shell\phcode"
  !insertmacro PhoenixNotifyShell
!macroend
