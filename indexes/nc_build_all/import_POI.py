# coding: utf-8
# Téléchargement et traitement des POIS
"""
Sources :
- SERAIL Immeubles (REFIL) : open data (xlsx)
- SERAIL Atlas : open data (xlsx)
- POI BDLOC (DITTT) : utilisation du Feature Layer hebergé dans l'ArcGIS Online du gouv (Opendata)
NB : seront exclus des POIs BDLOC les immeubles et atlas issus de SERAIL
"""
import pandas as pd

import myutils
import os
import sys
import json
import logging

CWD = os.path.dirname(os.path.realpath(__file__))


output_folder = CWD
if os.environ.get("STORAGE_FS_DIR", None):
    output_folder = os.path.join(os.environ.get("STORAGE_FS_DIR"), "poi", "data")


logger = logging.getLogger('ncadresse')

logger.info(f"Dossier d'export de données : {output_folder}")

def clean_str(serie):
    """Supprime espaces insécables et espaces en début/fin (clés de jointure)"""
    return serie.str.replace("\xa0", " ").str.strip()


atlas_theme_keys = ["theme1", "theme2", "theme3"]

category_clean = pd.read_excel(os.path.join(CWD,"clean_cat.xlsx"))
category_clean[["category", "complet_cat"]] = category_clean[["category", "complet_cat"]].apply(clean_str)
type_clean = pd.read_excel(os.path.join(CWD,"clean_type.xlsx"))
type_clean[["type", "type_complet"]] = type_clean[["type", "type_complet"]].apply(clean_str)
serail_atlas_matchings_df = pd.read_excel(os.path.join(CWD,"serail_atlas_matchings.xlsx"))
# Thèmes vides -> "" pour éviter que pandas apparie les NaN entre eux
serail_atlas_matchings_df[atlas_theme_keys] = serail_atlas_matchings_df[atlas_theme_keys].fillna("").apply(clean_str)
serail_atlas_matchings_df = serail_atlas_matchings_df.drop_duplicates(subset=atlas_theme_keys)


# URL du service REST
# BDLOC POIs
bdloc_fs_url = os.environ.get(
    "BDLOC_FEATURE_SERVICE_LAYER",
    "https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/ArcGIS/rest/services/BDLOC/FeatureServer/13"
)

# Centres voies BD LOC
bdloc_voies_fs_url = os.environ.get(
    "BDLOC_VOIE_FEATURE_SERVICE_LAYER",
    "https://services1.arcgis.com/TZcrgU6CIbqWt9Qv/ArcGIS/rest/services/BDLOC/FeatureServer/12"
)
# ATLAS
atlas_xlsx_url = os.environ.get(
    "ATLAS_XLSX_URL",
    "https://data.gouv.nc/api/explore/v2.1/catalog/datasets/atlas-equipements-publics-serail/exports/xlsx"
)
# REFIL
refil_xlsx_url = os.environ.get(
    "REFIL_XLSX_URL",
    "https://data.gouv.nc/api/explore/v2.1/catalog/datasets/referentiel-des-immeubles-localises-refil/exports/xlsx"
)



# Champs à reclasser
reclass = ["name", "toponym", "citycode", "city", "category", "type", "source", "lon", "lat", "id"]

logger.info("Téléchargement de la BDLOC (POI) et import en geodataframe...")
bdloc_df = myutils.get_geodf_from_featureservice(bdloc_fs_url)
logger.info("Téléchargement de la BDLOC (centre de voie) et import en geodataframe...")
bdloc_voie_df = myutils.get_geodf_from_featureservice(bdloc_voies_fs_url)
logger.info("Téléchargement de l'atlas SERAIL et import en geodataframe...")
atlas_df = myutils.get_df_from_xlsx_url(atlas_xlsx_url, os.path.join(output_folder, "tmp_atlas_xlsx.xlsx"))
logger.info("Téléchargement de REFIL et import en dataframe...")
refil_df = myutils.get_df_from_xlsx_url(refil_xlsx_url, os.path.join(output_folder, "tmp_refil_xlsx.xlsx"))


#################### ATLAS SERAIL #################
logger.info("--- Atlas SERAIL ---")
logger.info("point_Geo vers X et Y...")
atlas_df[['lat', 'lon']] = atlas_df['geo_point_2d'].str.split(', ', expand=True)
atlas_df['lon'] = atlas_df['lon'].astype(float) 
atlas_df['lat'] = atlas_df['lat'].astype(float) 

atlas_df['ident'] = atlas_df['ident'].astype(str) 

# Recup des category et type selon les matchings (theme1 + theme2 + theme3)
atlas_df[atlas_theme_keys] = atlas_df[atlas_theme_keys].fillna("").astype(str).apply(clean_str)
atlas_df = atlas_df.merge(
    serail_atlas_matchings_df[atlas_theme_keys + ["category", "type"]],
    on=atlas_theme_keys, how="left", validate="many_to_one", indicator=True
)
atlas_unmatched = atlas_df[atlas_df["_merge"] == "left_only"]
if not atlas_unmatched.empty:
    logger.warning(
        f"{len(atlas_unmatched)} équipements Atlas sans correspondance de catégorie "
        f"(à ajouter dans serail_atlas_matchings.xlsx) :\n"
        + atlas_unmatched.groupby(atlas_theme_keys).size().to_string()
    )
atlas_df = atlas_df.drop(columns="_merge")

logger.info("Nettoyage et renommage des champs...")
atlas_df["lib_ville"] = atlas_df["lib_norme"]
atlas_col_to_keep = ["lib_ville", "lib_norme","lib_court","apparten","lon","lat", "ident", "category", "type"]
atlas_df = atlas_df[atlas_col_to_keep]

logger.info("Calcul du code commune (depuis libelle)...")
com_name = {"apparten": "commune"}
atlas_df = atlas_df.rename(columns=com_name)
myutils.df_compute_code_comm(atlas_df)

rename_atlas = {
    "lib_ville": "name",
    "lib_norme": "toponym",
    "commune": "city",
    "ident": "id",
    "lon": "lon",
    "lat": "lat",
    "code_comm": "citycode"
}
atlas_df = atlas_df.rename(columns=rename_atlas)
atlas_df["source"] = 'Atlas SERAIL'
atlas_df["id"] = 'SERAIL_ATLAS_' + atlas_df["id"]
atlas_df = atlas_df[reclass]

#################### REFIL SERAIL #################
logger.info("--- Refil (immeubles) SERAIL ---")
logger.info("Nettoyage et renommage des champs...")
refil_to_keep = ["nom", "ident", "idadrs1", "libadrs1","apparten","point_geo"]
refil_df = refil_df[refil_to_keep]

# Split point_geo par , pour refil
logger.info("point_Geo vers X et Y...")
refil_df[['lat', 'lon']] = refil_df['point_geo'].str.split(', ', expand=True)
refil_df['lon'] = refil_df['lon'].astype(float) 
refil_df['lat'] = refil_df['lat'].astype(float)  

logger.info("Calcul du code commune (depuis libelle)...")
com_name_refil = {"apparten": "commune"}
refil_df = refil_df.rename(columns=com_name_refil)
myutils.df_compute_code_comm(refil_df)

# Créer champs category pour base refil
refil_df["category"] = "LOCAL"
refil_df["type"] = "Imm"

rename_refil = {
    "nom": "name",
    "ident": "id",
    "libadrs1": "toponym",
    "commune": "city",
    "code_comm": "citycode"
}
refil_df = refil_df.rename(columns=rename_refil)
refil_df["source"] = 'REFIL SERAIL'
refil_df["id"] = "SERAIL_REFIL_" + refil_df["id"].astype(str)
refil_df = refil_df[reclass]

#################### BDLOC #################
logger.info("----------- BD LOC -------------")
logger.info("Suppression des données SERAIL (déjà intégrées via REFIL et Atlas)...")
bdloc_df = bdloc_df[bdloc_df.origine != "SERAIL"]

# logger.info("Géométrie vers X et Y...")
bdloc_df["X"] = bdloc_df.geometry.x
bdloc_df["Y"] = bdloc_df.geometry.y

logger.info("Calcul du code commune (depuis commune)...")
myutils.df_compute_code_comm(bdloc_df, "commune")

# Calcul code_comm depuis commune (libelle)
logger.info("Calcul du libelle commune (depuis code_comm)...")
myutils.df_compute_commune(bdloc_df, "code_comm")

logger.info("Nettoyage et renommage des champs...")
column_to_keep = ["libelle", "libel_abr", "categorie", "code_comm", "commune", "type", "X", "Y", "globalid"]
bdloc_df = bdloc_df[column_to_keep]
# Champs à renommer
renommage_champs = {
    "libelle": "name",
    "libel_abr": "toponym",
    "categorie": "category",
    "code_comm": "citycode",
    "globalid": "id",
    "commune": "city",
    "X": "lon",
    "Y": "lat"
}
bdloc_df = bdloc_df.rename(columns=renommage_champs)
bdloc_df["source"] = 'BDLOC DITTT'
bdloc_df["id"] = 'BDLOC_' + bdloc_df["id"]
bdloc_df = bdloc_df[reclass]

#################### BDLOC #################
logger.info("----------- BD LOC - centre voie -------------")

# logger.info("Géométrie vers X et Y...")
if bdloc_voie_df is not None:
    bdloc_voie_df["X"] = bdloc_voie_df.geometry.x
    bdloc_voie_df["Y"] = bdloc_voie_df.geometry.y

    logger.info("Calcul du code commune (depuis commune)...")
    myutils.df_compute_code_comm(bdloc_voie_df, "commune")


    # Calcul code_comm depuis commune (libelle)
    logger.info("Calcul du libelle commune (depuis code_comm)...")
    myutils.df_compute_commune(bdloc_voie_df, "code_comm")

    logger.info("Nettoyage et renommage des champs...")
    column_to_keep = ["libelle", "libel_abr", "categorie", "code_comm", "commune", "type", "X", "Y", "globalid"]
    bdloc_voie_df = bdloc_voie_df[column_to_keep]
    # Champs à renommer
    renommage_champs = {
        "libelle": "name",
        "libel_abr": "toponym",
        "categorie": "category",
        "code_comm": "citycode",
        "globalid": "id",
        "commune": "city",
        "X": "lon",
        "Y": "lat",
        "type": "type"
    }
    bdloc_voie_df = bdloc_voie_df.rename(columns=renommage_champs)
    bdloc_voie_df["source"] = 'BDLOC DITTT'
    bdloc_voie_df["id"] = 'BDLOC_' + bdloc_voie_df["id"]
    bdloc_voie_df = bdloc_voie_df[reclass]
else:
    logger.error("Aucun centre de voie disponible")

############ FUSION #########################
logger.info("----------- FUSION -------------")
logger.info("Combinaison des 3 sources...")
poi_result_df = pd.concat([df for df in [refil_df, atlas_df, bdloc_df, bdloc_voie_df] if df is not None])

# Ajouter labelle propre pour category et type
poi_result_df["category"] = clean_str(poi_result_df["category"])
poi_result_df["type"] = clean_str(poi_result_df["type"])
poi_result_df = poi_result_df.merge(category_clean, on="category", how="left", validate="many_to_one")
poi_result_df = poi_result_df.merge(type_clean, on="type", how="left", validate="many_to_one")
for code_col, label_col in [("category", "complet_cat"), ("type", "type_complet")]:
    unmatched = poi_result_df.loc[poi_result_df[label_col].isna() & poi_result_df[code_col].notna(), code_col]
    if not unmatched.empty:
        logger.warning(f"Codes {code_col} sans libellé propre : {unmatched.value_counts().to_dict()}")
# Pour les non réussi, on remet la category ou le type non propre
poi_result_df["complet_cat"] = poi_result_df['complet_cat'].fillna(poi_result_df['category'])
poi_result_df["type_complet"] = poi_result_df['type_complet'].fillna(poi_result_df['type'])
# Si pas de complet_cat, on met valeur par defaut LOCALISATION
poi_result_df["complet_cat"] = poi_result_df["complet_cat"].fillna("LOCALISATION")

# clean cat et type label
name_clean = {
    "category": "old_cat",
    "type": "old_typ",
    "complet_cat": "category",
    "type_complet": "type"
}
poi_result_df = poi_result_df.rename(columns=name_clean)
poi_result_df = poi_result_df[reclass]

# Si name est vide, on y injecte toponym (exemple centre voie C.R.22 sans name)
# NB : chaînes vides/blanches -> NaN, sinon fillna ne les remplace pas
for col in ["name", "toponym"]:
    poi_result_df[col] = poi_result_df[col].mask(poi_result_df[col].fillna("").astype(str).str.strip() == "")
poi_result_df["name"] = poi_result_df["name"].fillna(poi_result_df["toponym"])
poi_result_df["toponym"] = poi_result_df["toponym"].fillna(poi_result_df["name"])

# Export en ndjson
logger.info("Export en ndjson...")
poi_result_df.to_json(os.path.join(output_folder, "poi.ndjson"), orient='records', lines=True)

# listing des categories
categories = poi_result_df["category"].unique()
# export des categories
categories_dict = {c:[] for c in categories}
with open(os.path.join(output_folder, "categories.json"), "w", encoding='utf-8') as f:
    json.dump(categories_dict, f)
