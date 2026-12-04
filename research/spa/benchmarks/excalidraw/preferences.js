export async function openPreferences(){
 const response=await fetch('/api/preferences');const preferences=await response.json();
 document.getElementById('settings').textContent='Preferences: '+preferences.theme;
 document.getElementById('settings').hidden=false;
}