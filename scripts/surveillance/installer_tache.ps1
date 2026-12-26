# Housekeeper : installe la tâche Windows « Housekeeper - WSL toujours actif ».
#
# À lancer par l'administrateur, dans une fenêtre PowerShell ouverte en administrateur :
#     powershell -ExecutionPolicy Bypass -File <dossier>\installer_tache.ps1
#
# Ce que fait ce script
#   1. lit housekeeper-wsl-actif.xml, à côté de lui (aucun compte dedans) ;
#   2. refuse de continuer si une tâche de ce nom existe déjà ;
#   3. importe la tâche avec schtasks /create /xml, pour le compte Windows
#      courant (/ru) ; Windows demande lui-même le mot de passe (/rp *), que
#      seul l'administrateur tape, dans cette fenêtre ;
#   4. affiche l'état de la tâche et le retour arrière.
#
# Le script ne lit, ne stocke et ne transmet aucun mot de passe.
#
# Retour arrière (désactiver, sans rien supprimer)
#     schtasks /change /tn "Housekeeper - WSL toujours actif" /disable
# Pour la réactiver
#     schtasks /change /tn "Housekeeper - WSL toujours actif" /enable
#
# Option -Simulation : affiche seulement ce qui serait fait, sans rien créer.

param(
    [switch]$Simulation
)

$ErrorActionPreference = 'Stop'

$NomTache = 'Housekeeper - WSL toujours actif'
$Fichier = Join-Path $PSScriptRoot 'housekeeper-wsl-actif.xml'
$Utilisateur = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $Fichier)) {
    Write-Host "Fichier introuvable : housekeeper-wsl-actif.xml doit être à côté du script."
    exit 2
}

$estAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $estAdmin -and -not $Simulation) {
    Write-Host "Ouvrir PowerShell en administrateur (clic droit, Exécuter en tant qu'administrateur), puis relancer."
    exit 3
}

# Le XML doit être lisible avant tout import.
try {
    [xml]$contenu = Get-Content -LiteralPath $Fichier -Raw -Encoding UTF8
} catch {
    Write-Host "Le fichier XML est illisible."
    exit 4
}

$ancienMode = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& schtasks.exe /query /tn $NomTache 2>$null | Out-Null
$existe = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $ancienMode

if ($existe) {
    Write-Host "La tâche '$NomTache' existe déjà. Rien n'est modifié."
    Write-Host "Pour la désactiver : schtasks /change /tn `"$NomTache`" /disable"
    exit 5
}

if ($Simulation) {
    Write-Host "Simulation. Rien n'est créé."
    Write-Host "Serait lancé : schtasks /create /tn `"$NomTache`" /xml <fichier UTF-16 temporaire> /ru $Utilisateur /rp *"
    exit 0
}

# schtasks attend de l'UTF-16 : copie temporaire convertie, supprimée ensuite.
$temporaire = Join-Path $env:TEMP ("housekeeper-wsl-actif-" + [guid]::NewGuid().ToString('N') + '.xml')

try {
    $texte = (Get-Content -LiteralPath $Fichier -Raw -Encoding UTF8) -replace 'encoding="UTF-8"', 'encoding="UTF-16"'
    [System.IO.File]::WriteAllText($temporaire, $texte, [System.Text.Encoding]::Unicode)

    Write-Host "Création de la tâche '$NomTache' pour le compte $Utilisateur."
    Write-Host "Windows va demander le mot de passe de ce compte. Le taper ici, il ne s'affiche pas."

    & schtasks.exe /create /tn $NomTache /xml $temporaire /ru $Utilisateur /rp *
    $code = $LASTEXITCODE
} finally {
    if (Test-Path -LiteralPath $temporaire) {
        Remove-Item -LiteralPath $temporaire -Force
    }
}

if ($code -ne 0) {
    Write-Host "La création a échoué (code $code). Rien n'a été modifié ailleurs."
    exit $code
}

Write-Host ""
Write-Host "Tâche créée. État."
& schtasks.exe /query /tn $NomTache /fo LIST

Write-Host ""
Write-Host "Retour arrière : schtasks /change /tn `"$NomTache`" /disable"
exit 0
