CREATE TABLE __nowui_file (
    version uuid PRIMARY KEY,
    upload uuid NOT NULL UNIQUE,
    original uuid NOT NULL,
    manifest text NOT NULL CHECK(length(manifest)=64),
    length bigint NOT NULL CHECK(length>=0),
    retain_until timestamptz NOT NULL,
    state text NOT NULL DEFAULT 'uploading'
        CHECK(state IN ('uploading','ready','retiring','removing','removed'))
);
CREATE TABLE __nowui_file_ref (
    version uuid NOT NULL,
    logical_file uuid NOT NULL,
    purpose uuid NOT NULL,
    reference uuid NOT NULL,
    PRIMARY KEY(version,logical_file,purpose,reference),
    UNIQUE(logical_file,purpose,reference)
);
GRANT SELECT,INSERT(version,upload,original,manifest,length,retain_until),UPDATE(state)
    ON __nowui_file TO {role};
GRANT SELECT,INSERT,DELETE ON __nowui_file_ref TO {role};
