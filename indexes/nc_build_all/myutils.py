# coding: utf-8

import pandas as pd
import requests
import os
import time
import logging

CWD = os.path.dirname(os.path.realpath(__file__))

COMMUNES = [line.split("\t") for line in """98801	BELEP
98802	BOULOUPARI
98802	BOULOUPARIS
98803	BOURAIL
98804	CANALA
98805	DUMBEA
98806	FARINO
98807	HIENGHENE
98808	HOUAILOU
98809	ILE DES PINS
98810	KAALA GOMEN
98811	KONE
98812	KOUMAC
98813	LA FOA
98814	LIFOU
98815	MARE
98816	MOINDOU
98817	MONT DORE
98818	NOUMEA
98819	OUEGOA
98820	OUVEA
98821	PAITA
98822	POINDIMIE
98823	PONERIHOUEN
98824	POUEBO
98825	POUEMBOUT
98826	POUM
98827	POYA
98828	SARRAMEA
98829	THIO
98830	TOUHO
98831	VOH
98832	YATE
98833	KOUAOUA""".split("\n")]


logger = logging.getLogger('ncadresse')

FEATURESERVICE_TIMEOUT = 120  # secondes par requête
FEATURESERVICE_RETRIES = 3    # nouvelles tentatives par requête en cas d'erreur transitoire
FEATURESERVICE_RETRY_DELAY = 5  # secondes, doublé à chaque tentative
MIN_PAGE_SIZE = 100  # taille de page minimale lors du repli après échec


class FeatureServiceError(Exception):
    pass


def _arcgis_get(url, params):
    """GET sur un service ArcGIS, avec nouvelles tentatives sur les erreurs transitoires.
    ArcGIS peut répondre HTTP 200 avec un objet {"error": ...} : c'est traité comme une erreur."""
    last_error = None
    for attempt in range(FEATURESERVICE_RETRIES + 1):
        if attempt > 0:
            delay = FEATURESERVICE_RETRY_DELAY * 2 ** (attempt - 1)
            logger.warning(f"Nouvelle tentative {attempt}/{FEATURESERVICE_RETRIES} dans {delay} s : {last_error}")
            time.sleep(delay)
        try:
            response = requests.get(url, params=params, timeout=FEATURESERVICE_TIMEOUT)
        except requests.RequestException as e:
            last_error = f"{url} : {e}"
            continue
        if response.status_code >= 500 or response.status_code == 429:
            last_error = f"{url} : HTTP {response.status_code}"
            continue
        if response.status_code != 200:
            raise FeatureServiceError(f"{url} : HTTP {response.status_code}")
        try:
            data = response.json()
        except ValueError:
            last_error = f"{url} : réponse non JSON"
            continue
        if "error" in data:
            error = data["error"] or {}
            last_error = f"{url} : erreur ArcGIS {error}"
            code = error.get("code") if isinstance(error, dict) else None
            # Erreur définitive (couche inexistante, requête invalide, droits) : inutile de réessayer
            if isinstance(code, int) and 400 <= code < 500 and code != 429:
                raise FeatureServiceError(last_error)
            continue
        return data
    raise FeatureServiceError(f"Échec après {FEATURESERVICE_RETRIES + 1} tentatives — {last_error}")


def _is_transfer_limit_exceeded(data):
    # En f=geojson, ArcGIS place le drapeau dans "properties" ; en f=json, à la racine
    return bool(data.get("exceededTransferLimit") or (data.get("properties") or {}).get("exceededTransferLimit"))


def get_geodf_from_featureservice(feature_layer_url, limit=None):
    """Récupère toutes les entités d'une couche de FeatureService ArcGIS (T1.2).

    - la taille de page est lue sur le serveur (maxRecordCount) à chaque appel, pas figée ;
    - si une page échoue malgré les nouvelles tentatives, elle est redemandée en
      deux fois plus petit (jusqu'à MIN_PAGE_SIZE) ;
    - les pages sont triées sur l'objectIdField pour que la pagination soit stable ;
    - on s'arrête sur exceededTransferLimit (et non sur une page incomplète, que le
      serveur peut renvoyer même s'il reste des entités) ;
    - le total récupéré est comparé au nombre annoncé par returnCountOnly : une
      récupération incomplète lève une erreur au lieu de produire un index tronqué.

    Retourne un DataFrame pandas (colonnes X/Y = lon/lat), ou None si la couche est vide."""
    layer_url = feature_layer_url.rstrip("/")
    query_url = layer_url + "/query"

    layer_info = _arcgis_get(layer_url, {"f": "json"})
    object_id_field = layer_info.get("objectIdField") or "OBJECTID"
    max_record_count = layer_info.get("maxRecordCount") or 1000
    page_size = min(limit or max_record_count, max_record_count)

    expected_count = _arcgis_get(query_url, {"where": "1=1", "returnCountOnly": "true", "f": "json"}).get("count")
    logger.info(f"{layer_url} : {expected_count} entités annoncées, pages de {page_size}")

    if expected_count == 0:
        return None

    features_by_id = {}
    offset = 0
    page = 0

    while True:
        params = {
            'where': '1=1',  # Condition pour récupérer toutes les entités
            'outFields': '*',  # Récupérer tous les champs
            'f': 'geojson',  # Format GeoJSON
            'orderByFields': object_id_field,  # Tri stable, indispensable à une pagination fiable
            'resultOffset': offset,  # Offset pour la pagination
            'resultRecordCount': page_size,  # Limite des enregistrements par requête
            'outSR': 4326  # NB : on demande du WGS84 en sortie pour avoir directement des lon / lat
        }
        try:
            data = _arcgis_get(query_url, params)
        except FeatureServiceError as e:
            # Repli : une page trop lourde pour le serveur (timeout, erreur) est
            # redemandée en plus petit, depuis le même offset
            if page_size <= MIN_PAGE_SIZE:
                raise
            page_size = max(MIN_PAGE_SIZE, page_size // 2)
            logger.warning(f"{layer_url} : échec de la page à l'offset {offset} ({e}), nouvel essai avec des pages de {page_size}")
            continue
        features = data.get("features") or []
        page += 1

        for feature in features:
            properties = feature.get("properties") or {}
            feature_id = feature.get("id", properties.get(object_id_field))
            # Sans identifiant, on garde l'entité telle quelle (clé unique)
            features_by_id[feature_id if feature_id is not None else ("noid", len(features_by_id))] = feature

        if not features or not _is_transfer_limit_exceeded(data):
            break

        # On avance du nombre d'entités réellement reçues, pas de la taille demandée
        offset += len(features)

    all_features = list(features_by_id.values())
    logger.info(f"{layer_url} : {len(all_features)} entités récupérées en {page} page(s)")

    if expected_count is not None and len(all_features) < expected_count:
        raise FeatureServiceError(
            f"{layer_url} : récupération incomplète, {len(all_features)} entités sur {expected_count} annoncées")
    if expected_count is not None and len(all_features) > expected_count:
        logger.warning(f"{layer_url} : {len(all_features)} entités récupérées pour {expected_count} annoncées (couche modifiée pendant la récupération ?)")

    if len(all_features) == 0:
        return None
    return features_to_dataframe(all_features)


def features_to_dataframe(features):
    """Convertit des entités GeoJSON ponctuelles en DataFrame pandas : une colonne
    par propriété, plus X et Y (lon/lat). Remplace geopandas, inutile pour de
    simples points (T1.4.c). Une géométrie absente ou non ponctuelle donne X/Y vides."""
    rows = []
    for feature in features:
        row = dict(feature.get("properties") or {})
        geometry = feature.get("geometry") or {}
        coordinates = geometry.get("coordinates") if geometry.get("type") == "Point" else None
        row["X"] = coordinates[0] if coordinates else None
        row["Y"] = coordinates[1] if coordinates else None
        rows.append(row)
    return pd.DataFrame(rows)

def get_df_from_xlsx_url(xlsx_url, filepath=None):
    if not filepath:
        filepath = "tmp_downloaded_xlsx.xlsx"
    if not filepath.endswith(".xlsx"):
        filepath += ".xlsx"
    with requests.get(xlsx_url, stream=True) as response:
        response.raise_for_status()
        with open(filepath, 'wb') as file:
            for chunk in response.iter_content(chunk_size=8192):  # Adjust chunk size as needed
                if chunk:  # Filter out keep-alive new chunks
                    file.write(chunk)
    df = pd.read_excel(filepath)
    os.remove(filepath)
    return df

def _compute_code_commune(value):
    if not value:
        return None
    value = value.upper().replace("-", "").replace("_", "").replace(" ", "")
    value_code = None
    if value.isdigit():
        value_code = int(value[-2:])
    for (code, libelle) in COMMUNES:
        short_code = int(code[-2:])
        libelle = libelle.upper().replace("-", "").replace("_", "").replace(" ", "")
        if code == value or libelle == value or value_code == short_code:
            return code
        
    return None


def _compute_commune(value):
    if not value:
        return None

    input_value = "00" + str(value)
    value = "988" + input_value[-2:]
    for (code, libelle) in COMMUNES:
        if code == value:
            return libelle
    return None


def df_compute_code_comm(df, column_commune=None):
    if not column_commune:
        column_commune = "commune"
    df["code_comm"] = df[column_commune].apply(_compute_code_commune)


def df_compute_commune(df, column_code=None):
    if not column_code:
        column_code = "code_com"
    df["commune"] = df[column_code].apply(_compute_commune)


if __name__ == "__main__":
    gdf_cadastre = get_geodf_from_featureservice(
        "https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/arcgis/rest/services/cadastre_centroide/FeatureServer/0")
    print(gdf_cadastre)
    gdf_poi = get_geodf_from_featureservice(
        "https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/ArcGIS/rest/services/BDLOC/FeatureServer/13")
    print(gdf_poi)

    df_compute_code_comm(gdf_cadastre)
    print(gdf_cadastre)
    pass

    df_compute_commune(gdf_poi)
    print(gdf_poi)
