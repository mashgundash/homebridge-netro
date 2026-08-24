# homebridge-netro

> Pilote tes zones d'arrosage **Netro** depuis l'app Maison et Siri, et lis ton capteur de sol
> **Whisperer**. Le plugin passe par l'API cloud Netro : aucune passerelle locale n'est nécessaire.

[![npm version](https://img.shields.io/npm/v/homebridge-netro.svg)](https://www.npmjs.com/package/homebridge-netro)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-netro.svg)](https://www.npmjs.com/package/homebridge-netro)
[![node](https://img.shields.io/node/v/homebridge-netro.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/homebridge-netro.svg)](LICENSE)

[☕ Buy me a coffee](https://paypal.me/mashgundash) · [English](README.md)

> L'interface de réglages et les messages du journal sont en anglais, comme le reste de
> l'écosystème Homebridge. Les libellés cités ici sont donc repris tels qu'ils apparaissent
> à l'écran.

## Matériel pris en charge

| Appareil | Pris en charge | Remarque |
|---|---|---|
| Spark, Sprite, Pixie, Stream | Oui | Une vanne par zone, arrosage manuel, état en direct |
| Capteur de sol Whisperer | Oui | Humidité du sol, température, ensoleillement, pile |
| Lampe Lapland S1 | **Non** | L'API publique Netro n'expose aucun point d'accès lampe, ni en v1 ni en v2. La prise en charge a été retirée en 2.0.0 plutôt que simulée |

Il te faut le **numéro de série** de chaque appareil, affiché dans l'app Netro sous
*Settings → Device → Serial*. Il sert aussi de clé d'API.

## Ce qui apparaît dans HomeKit

| Mesure | Service HomeKit | Unité affichée | Remarque |
|---|---|---|---|
| Zone d'arrosage | Vanne (irrigation) | Marche / arrêt, temps restant | Un accessoire par zone par défaut |
| Mode d'arrosage de la zone | Caractéristique personnalisée sur la vanne | `SMART`, `ASSISTANT`, `TIMER` | Affichée par Eve, Controller for HomeKit et Home+ ; ignorée par l'app Maison |
| Humidité du sol estimée, par zone | Capteur d'humidité | % | Estimation propre à Netro, rafraîchie quelques fois par jour. Publiée seulement pour les zones dont Netro a une valeur |
| Contrôleur activé | Interrupteur `<nom> Enabled` | Marche / arrêt | Active le contrôleur ou le met en veille |
| Suspendre l'arrosage | Interrupteur `<nom> No Watering` | Impulsion | Netro n'offre aucun moyen d'annuler une suspension, l'interrupteur se remet donc seul sur arrêt |
| État du contrôleur | Caractéristique personnalisée sur l'interrupteur *Enabled* | `ONLINE`, `WATERING`, `OFFLINE`… | Applications tierces uniquement |
| Humidité du sol Whisperer | Capteur d'humidité | % | |
| Température du sol Whisperer | Capteur de température | °C | |
| Ensoleillement Whisperer | Capteur de luminosité | lux | L'API renvoie des kilolux ; HomeKit plafonne à 100 000 lux |
| Pile du Whisperer | Batterie | % | Signalée faible à 20 % ou moins |

Trois limites à connaître avant de bâtir des automatisations là-dessus :

- **Arrêter une zone les arrête toutes, et annule les arrosages manuels en attente.**
  `stop_water` agit sur tout le contrôleur dans l'API
  Netro : il n'existe aucun arrêt par zone. Le plugin remet donc toutes les zones à zéro ensemble,
  et l'écrit dans le journal.
- **HomeKit plafonne la durée d'une vanne à 60 minutes.** Au-delà, il faut programmer l'arrosage
  dans l'app Netro.
- **Netro autorise 2000 appels d'API par appareil et par jour.** Le plugin suit le solde de chaque
  appareil séparément, ralentit sous 200 appels restants et suspend les appels de l'appareil épuisé
  — sans faire taire les autres.

## Prérequis

- Homebridge 1.8 ou 2.x
- Node.js 22 ou 24
- Un compte Netro avec au moins un appareil. Le contrôleur n'a pas besoin d'être en ligne : le
  cloud Netro sert quand même ses zones, la configuration est donc possible appareil débranché.
  Seules les commandes d'arrosage exigent l'appareil lui-même.

## Installation

Depuis l'interface Homebridge : **Plugins → chercher `homebridge-netro` → Install**.

Depuis un terminal sur une installation `hb-service` :

```bash
sudo hb-service add homebridge-netro
```

## Configuration

Ouvre **Plugins → Netro → Settings**. Le plugin ne fait rien tant qu'aucun appareil n'est ajouté.

**Netro devices** (appareils Netro) — une entrée par appareil :

- **Serial number (API key)** — le numéro de série affiché dans l'app Netro. Sans espace.
- **Custom name** — facultatif, utilisé dans le journal et pour l'accessoire contrôleur.
- **Device type** — laisse sur *Auto (detect)*. Un contrôleur est reconnu aux zones qu'il déclare,
  un Whisperer au fait que le point d'accès capteur réponde.
- **Expose only these zones** — vide pour exposer toutes les zones. Un numéro de zone par ligne,
  tel que numéroté dans l'app Netro. Une liste qui ne correspond à aucune zone est signalée comme
  une erreur, et rien n'est publié ni supprimé.
- **Manual watering duration for this device (minutes)** — remplace la valeur générale ci-dessous.

Réglages généraux :

- **Default watering duration (minutes)** — de 1 à 60, utilisée quand un appareil ne définit rien.
- **Status polling interval (seconds)** — de 300 à 3600, 600 par défaut. À 600 s, un appareil
  consomme environ 144 de ses 2000 appels quotidiens.
- **Suspension length (days)** — durée appliquée par l'interrupteur *No Watering*.
- **Remove accessories for zones that no longer exist** — actif par défaut. Une zone n'est
  supprimée qu'après avoir été déclarée absente deux fois de suite, et jamais tant que l'appareil
  est injoignable.
- **Accessory layout** — *un accessoire par zone* (défaut) ou *un accessoire d'irrigation groupant
  toutes les zones*. Le mode groupé utilise d'autres identifiants HomeKit : il doit être ajouté à
  nouveau dans l'app Maison, et les accessoires par zone sont conservés pour qu'un retour en
  arrière les restaure.
- **Netro API version** — v1 (numéro de série) ou v2 (clé d'API de compte). Certains appareils
  Netro récents ne répondent qu'en v2. Non testé par l'auteur : garde v1 tant que v1 fonctionne.
- **Account API key** — affiché seulement en v2. Clé générée sur netrohome.com sous
  *Account → API Key*.
- **Platform name** — le nom utilisé pour cette plateforme dans le journal Homebridge.

`config.json` équivalent :

```json
{
  "platforms": [
    {
      "platform": "Netro",
      "name": "Netro",
      "devices": [
        {
          "serial": "0011aabbccdd",
          "name": "Jardin",
          "type": "auto",
          "includeZones": [1, 2, 3],
          "defaultDurationMinutes": 10
        }
      ],
      "defaultDurationMinutes": 5,
      "pollInterval": 600,
      "suspendDays": 1,
      "autoPruneAccessories": true,
      "layout": "legacy",
      "apiVersion": "v1"
    }
  ]
}
```

## Dépannage

| Symptôme | Ce qu'il faut chercher dans le journal |
|---|---|
| Aucune vanne n'apparaît | `[Discover] … reported no usable zone` ou `[Config] … "Expose only these zones" … matches none of the` — vide le filtre de zones et vérifie le numéro de série |
| Tout affiche « Pas de réponse » | `[Netro] … the controller reports status OFFLINE` — le contrôleur a perdu sa liaison avec le cloud Netro, ce n'est pas un problème de plugin |
| `Netro error 1 … Invalid key` | Le numéro de série est faux, ou il appartient à un autre compte |
| `Netro error 3` / `[Quota] Netro daily quota exceeded` | Trop d'appels aujourd'hui. Augmente **Status polling interval** ; le quota est remis à zéro à minuit UTC |
| Une vanne reste ouverte après extinction | `[Watering] … stop_water FAILED after 3 attempts` — c'est volontaire : l'eau coule peut-être encore, le plugin refuse d'afficher la vanne comme fermée |
| Un accessoire supprimé revient | L'appareil le déclare toujours. Supprime la zone dans l'app Netro, ou exclus-la via **Expose only these zones** |

## Journal des versions

Voir [CHANGELOG.md](CHANGELOG.md) et les
[versions publiées sur GitHub](https://github.com/mashgundash/homebridge-netro/releases).

## Licence et support

MIT — voir [LICENSE](LICENSE). Écrit par **Régis Jehl (mashgundash)**.
Bogues et idées : [issues GitHub](https://github.com/mashgundash/homebridge-netro/issues).
Si ça te fait gagner du temps : [☕ Buy me a coffee](https://paypal.me/mashgundash).
