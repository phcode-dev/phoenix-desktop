/**
 * Signs a Windows file with the code signing certificate in Azure Key Vault. electron-builder
 * calls it for the app exe, the exe files in the resources, the uninstaller and the installer
 * (win.sign in electron-builder.config.js). Used in the signed release builds only.
 *
 * Needs AzureSignTool in the path (`dotnet tool install --global AzureSignTool`) and these
 * environment variables, which the release workflow sets from the repository secrets:
 * AZURE_KEY_VAULT_URI, AZURE_CLIENT_ID, AZURE_TENANT_ID, AZURE_CLIENT_SECRET, AZURE_CERT_NAME.
 *
 * A file that already has a valid signature of its publisher keeps it (phnode.exe is the node
 * of the OpenJS Foundation, src-node has exe files of Microsoft and others).
 */
const { execFileSync } = require('child_process');
const path = require('path');

const REQUIRED_ENV = ['AZURE_KEY_VAULT_URI', 'AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_CERT_NAME'];
// the timestamp server that the Tauri release builds used
const TIMESTAMP_URL = 'http://timestamp.globalsign.com/tsa/advanced';

/**
 * @param {string} file
 * @returns {string} the subject of the signer if the file has a valid signature, or ''
 */
function getValidSigner(file) {
    const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:PHOENIX_FILE_TO_CHECK;' +
        ' if ($s.Status -eq "Valid") { $s.SignerCertificate.Subject }';
    try {
        return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
            env: { ...process.env, PHOENIX_FILE_TO_CHECK: file },
            encoding: 'utf8'
        }).trim();
    } catch (e) {
        return '';
    }
}

module.exports = async function signWindowsFile(configuration) {
    const file = configuration.path;
    const name = path.basename(file);
    const missing = REQUIRED_ENV.filter(key => !process.env[key]);
    if (missing.length) {
        throw new Error(`Cannot sign ${name}: environment variables not set: ${missing.join(', ')}`);
    }
    const signer = getValidSigner(file);
    if (signer) {
        console.log(`  • kept the signature of ${name}  signer=${signer.split(',')[0]}`);
        return;
    }
    try {
        execFileSync('AzureSignTool', [
            'sign',
            '-kvu', process.env.AZURE_KEY_VAULT_URI,
            '-kvi', process.env.AZURE_CLIENT_ID,
            '-kvt', process.env.AZURE_TENANT_ID,
            '-kvs', process.env.AZURE_CLIENT_SECRET,
            '-kvc', process.env.AZURE_CERT_NAME,
            '-tr', TIMESTAMP_URL,
            '-td', 'sha256',
            '-fd', 'sha256',
            file
        ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    } catch (e) {
        // not e.message: it has the command line, with the secrets
        throw new Error(`AzureSignTool failed for ${name} (exit code ${e.status}):\n${e.stdout || ''}\n${e.stderr || ''}`);
    }
    console.log(`  • signed with AzureSignTool  file=${name}`);
};
