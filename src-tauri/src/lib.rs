use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

static LIBRARY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Track {
    id: String,
    file_name: String,
    path: String,
    title: String,
    artist: String,
    album: String,
    cover: String,
    duration: Option<f64>,
    #[serde(default)]
    liked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrackMetadata {
    id: String,
    title: String,
    artist: String,
    album: String,
    cover: String,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    liked: Option<bool>,
}

fn library_file(app_data: &Path) -> PathBuf {
    app_data.join("library.json")
}

fn read_library(app_data: &Path) -> Result<Vec<Track>, String> {
    let path = library_file(app_data);
    if !path.exists() {
        return Ok(Vec::new());
    }

    let contents = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read the music library: {error}"))?;
    serde_json::from_str(&contents)
        .map_err(|error| format!("The saved music library is invalid: {error}"))
}

fn write_library(app_data: &Path, tracks: &[Track]) -> Result<(), String> {
    fs::create_dir_all(app_data)
        .map_err(|error| format!("Could not create the app data folder: {error}"))?;
    let contents = serde_json::to_vec_pretty(tracks)
        .map_err(|error| format!("Could not encode the music library: {error}"))?;
    let temporary_path = app_data.join("library.json.tmp");
    fs::write(&temporary_path, contents)
        .map_err(|error| format!("Could not save the music library: {error}"))?;
    if let Err(error) = fs::rename(&temporary_path, library_file(app_data)) {
        let _ = fs::remove_file(temporary_path);
        return Err(format!(
            "Could not finish saving the music library: {error}"
        ));
    }
    Ok(())
}

fn files_match(left: &Path, right: &Path) -> Result<bool, String> {
    let left_size = fs::metadata(left)
        .map_err(|error| format!("Could not inspect {}: {error}", left.display()))?
        .len();
    let right_size = fs::metadata(right)
        .map_err(|error| format!("Could not inspect {}: {error}", right.display()))?
        .len();
    if left_size != right_size {
        return Ok(false);
    }

    let mut left_file = fs::File::open(left)
        .map_err(|error| format!("Could not read {}: {error}", left.display()))?;
    let mut right_file = fs::File::open(right)
        .map_err(|error| format!("Could not read {}: {error}", right.display()))?;
    let mut left_buffer = [0; 64 * 1024];
    let mut right_buffer = [0; 64 * 1024];
    loop {
        let left_read = left_file
            .read(&mut left_buffer)
            .map_err(|error| format!("Could not read {}: {error}", left.display()))?;
        let right_read = right_file
            .read(&mut right_buffer)
            .map_err(|error| format!("Could not read {}: {error}", right.display()))?;
        if left_read != right_read || left_buffer[..left_read] != right_buffer[..right_read] {
            return Ok(false);
        }
        if left_read == 0 {
            return Ok(true);
        }
    }
}

fn list_tracks_from(app_data: PathBuf) -> Result<Vec<Track>, String> {
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "The music library is busy.".to_string())?;
    read_library(&app_data)
}

fn collect_audio_files(
    paths: Vec<String>,
    allowed_extensions: &[String],
) -> Result<Vec<PathBuf>, String> {
    let allowed: HashSet<&str> = allowed_extensions.iter().map(String::as_str).collect();
    let mut pending: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let mut files = Vec::new();

    while let Some(path) = pending.pop() {
        if path.is_file() {
            let extension = path
                .extension()
                .and_then(|value| value.to_str())
                .map(str::to_ascii_lowercase);
            if extension
                .as_deref()
                .is_some_and(|value| allowed.contains(value))
            {
                files.push(path);
            } else {
                return Err(format!("Unsupported audio file: {}", path.display()));
            }
        } else if path.is_dir() {
            let entries = fs::read_dir(&path)
                .map_err(|error| format!("Could not read folder {}: {error}", path.display()))?;
            for entry in entries {
                let entry = entry.map_err(|error| {
                    format!("Could not read an item in {}: {error}", path.display())
                })?;
                let kind = entry
                    .file_type()
                    .map_err(|error| format!("Could not inspect a selected file: {error}"))?;
                if kind.is_dir() {
                    pending.push(entry.path());
                } else if kind.is_file() {
                    let file = entry.path();
                    let extension = file
                        .extension()
                        .and_then(|value| value.to_str())
                        .map(str::to_ascii_lowercase);
                    if extension
                        .as_deref()
                        .is_some_and(|value| allowed.contains(value))
                    {
                        files.push(file);
                    }
                }
            }
        } else {
            return Err(format!("Could not read selected path: {}", path.display()));
        }
    }

    files.sort();
    files.dedup();
    if files.is_empty() {
        return Err("No supported audio files were found in the selection.".to_string());
    }
    Ok(files)
}

fn import_tracks_into(
    app_data: PathBuf,
    paths: Vec<String>,
    allowed_extensions: Vec<String>,
) -> Result<Vec<Track>, String> {
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "The music library is busy.".to_string())?;
    let paths = collect_audio_files(paths, &allowed_extensions)?;
    let music_dir = app_data.join("music");
    fs::create_dir_all(&music_dir)
        .map_err(|error| format!("Could not create the music folder: {error}"))?;

    let existing_tracks = read_library(&app_data)?;
    let mut tracks: Vec<Track> = Vec::new();
    let mut duplicate_paths = Vec::new();
    let mut library_changed = false;
    for candidate in existing_tracks {
        let candidate_path = Path::new(&candidate.path);
        let mut duplicate_index = None;
        for (index, track) in tracks.iter().enumerate() {
            if track.source_path.is_some() && track.source_path == candidate.source_path {
                duplicate_index = Some(index);
                break;
            }
            let existing_path = Path::new(&track.path);
            if track.file_name == candidate.file_name
                && existing_path.is_file()
                && candidate_path.is_file()
                && files_match(existing_path, candidate_path)?
            {
                duplicate_index = Some(index);
                break;
            }
        }
        if let Some(index) = duplicate_index {
            if tracks[index].source_path.is_none() && candidate.source_path.is_some() {
                tracks[index].source_path = candidate.source_path;
            }
            if candidate.path != tracks[index].path {
                duplicate_paths.push(candidate_path.to_path_buf());
            }
            library_changed = true;
        } else {
            tracks.push(candidate);
        }
    }
    let mut imported = Vec::new();
    let mut copied_paths = Vec::new();
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("Could not create a unique track ID: {error}"))?
        .as_nanos();

    let mut index = 0;
    for source_path in &paths {
        let canonical_source = source_path
            .canonicalize()
            .map_err(|error| format!("Could not resolve {}: {error}", source_path.display()))?
            .to_string_lossy()
            .into_owned();
        let file_name = source_path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("Unknown track")
            .to_string();
        let mut duplicate_index = None;
        for (track_index, track) in tracks.iter().enumerate() {
            if track.source_path.as_deref() == Some(canonical_source.as_str()) {
                duplicate_index = Some(track_index);
                break;
            }
            let existing_path = Path::new(&track.path);
            if track.file_name == file_name
                && existing_path.is_file()
                && files_match(source_path, existing_path)?
            {
                duplicate_index = Some(track_index);
                break;
            }
        }
        if let Some(track_index) = duplicate_index {
            if tracks[track_index].source_path.is_none() {
                tracks[track_index].source_path = Some(canonical_source);
                library_changed = true;
            }
            continue;
        }

        let extension = source_path
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .expect("collected audio file has an extension");

        let (id, destination) = loop {
            let id = format!("{timestamp}-{index}");
            index += 1;
            let destination = music_dir.join(format!("{id}.{extension}"));
            if !destination.exists() && !tracks.iter().any(|track| track.id == id) {
                break (id, destination);
            }
        };
        copied_paths.push(destination.clone());
        if let Err(error) = fs::copy(source_path, &destination) {
            for path in &copied_paths {
                let _ = fs::remove_file(path);
            }
            return Err(format!("Could not copy {}: {error}", source_path.display()));
        }

        let title = source_path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("Unknown track")
            .to_string();
        imported.push(Track {
            id,
            file_name,
            path: destination.to_string_lossy().into_owned(),
            title,
            artist: "Unknown artist".to_string(),
            album: String::new(),
            cover: String::new(),
            duration: None,
            liked: false,
            source_path: Some(canonical_source),
        });
    }

    tracks.extend(imported.iter().cloned());
    if !imported.is_empty() || library_changed {
        if let Err(error) = write_library(&app_data, &tracks) {
            for path in &copied_paths {
                let _ = fs::remove_file(path);
            }
            return Err(error);
        }
        for path in duplicate_paths {
            if let Err(error) = fs::remove_file(&path) {
                eprintln!(
                    "Could not remove duplicate music copy {}: {error}",
                    path.display()
                );
            }
        }
    }

    Ok(imported)
}

fn update_tracks_in(app_data: PathBuf, updates: Vec<TrackMetadata>) -> Result<(), String> {
    let _guard = LIBRARY_LOCK
        .lock()
        .map_err(|_| "The music library is busy.".to_string())?;
    let mut tracks = read_library(&app_data)?;
    for update in updates {
        if let Some(track) = tracks.iter_mut().find(|track| track.id == update.id) {
            track.title = update.title;
            track.artist = update.artist;
            track.album = update.album;
            track.cover = update.cover;
            if update.duration.is_some() {
                track.duration = update.duration;
            }
            if let Some(liked) = update.liked {
                track.liked = liked;
            }
        }
    }
    write_library(&app_data, &tracks)
}

#[tauri::command]
async fn list_tracks(app: AppHandle) -> Result<Vec<Track>, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not find the app data folder: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || list_tracks_from(app_data))
        .await
        .map_err(|error| format!("Could not load the music library: {error}"))?
}

#[tauri::command]
async fn import_tracks(
    app: AppHandle,
    paths: Vec<String>,
    allowed_extensions: Vec<String>,
) -> Result<Vec<Track>, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not find the app data folder: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        import_tracks_into(app_data, paths, allowed_extensions)
    })
    .await
    .map_err(|error| format!("Could not import music: {error}"))?
}

#[tauri::command]
async fn update_track_metadata(app: AppHandle, updates: Vec<TrackMetadata>) -> Result<(), String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not find the app data folder: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || update_tracks_in(app_data, updates))
        .await
        .map_err(|error| format!("Could not update music metadata: {error}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_tracks,
            import_tracks,
            update_track_metadata
        ])
        .run(tauri::generate_context!())
        .expect("error while running W4V3");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_DIRECTORY_COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn temporary_app_data() -> PathBuf {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be available")
            .as_nanos();
        let sequence = TEST_DIRECTORY_COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "w4v3-test-{}-{timestamp}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn older_library_tracks_default_to_not_favorited() {
        let track: Track = serde_json::from_str(
            r#"{"id":"track-1","fileName":"song.mp3","path":"/music/song.mp3","title":"Song","artist":"Artist","album":"","cover":"","duration":null}"#,
        )
        .unwrap();
        assert!(!track.liked);
    }

    #[test]
    fn copied_tracks_and_metadata_survive_a_library_reload() {
        let app_data = temporary_app_data();
        let source_dir = app_data.join("source");
        fs::create_dir_all(&source_dir).unwrap();
        let source = source_dir.join("sample.mp3");
        fs::write(&source, b"audio bytes").unwrap();

        let imported = import_tracks_into(
            app_data.clone(),
            vec![source.to_string_lossy().into_owned()],
            vec!["mp3".to_string()],
        )
        .unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(fs::read(&imported[0].path).unwrap(), b"audio bytes");

        update_tracks_in(
            app_data.clone(),
            vec![TrackMetadata {
                id: imported[0].id.clone(),
                title: "Tagged title".to_string(),
                artist: "Tagged artist".to_string(),
                album: "Tagged album".to_string(),
                cover: String::new(),
                duration: Some(187.5),
                liked: Some(true),
            }],
        )
        .unwrap();
        let restored = list_tracks_from(app_data.clone()).unwrap();
        assert_eq!(restored[0].title, "Tagged title");
        assert_eq!(restored[0].artist, "Tagged artist");
        assert_eq!(restored[0].path, imported[0].path);
        assert_eq!(restored[0].duration, Some(187.5));
        assert!(restored[0].liked);
        assert_eq!(
            restored[0].source_path.as_deref(),
            Some(source.canonicalize().unwrap().to_string_lossy().as_ref())
        );

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn invalid_import_does_not_leave_partial_copies() {
        let app_data = temporary_app_data();
        let source_dir = app_data.join("source");
        fs::create_dir_all(&source_dir).unwrap();
        let source = source_dir.join("sample.mp3");
        let unsupported = source_dir.join("notes.txt");
        fs::write(&source, b"audio bytes").unwrap();
        fs::write(&unsupported, b"not audio").unwrap();

        let result = import_tracks_into(
            app_data.clone(),
            vec![
                source.to_string_lossy().into_owned(),
                unsupported.to_string_lossy().into_owned(),
            ],
            vec!["mp3".to_string()],
        );
        assert!(result.is_err());
        assert!(!app_data.join("music").exists());
        assert!(!library_file(&app_data).exists());

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn importing_a_folder_copies_supported_audio_recursively() {
        let app_data = temporary_app_data();
        let source_dir = app_data.join("source");
        let album_dir = source_dir.join("Album");
        fs::create_dir_all(&album_dir).unwrap();
        fs::write(album_dir.join("song.mp3"), b"audio bytes").unwrap();
        fs::write(album_dir.join("readme.txt"), b"not audio").unwrap();

        let imported = import_tracks_into(
            app_data.clone(),
            vec![source_dir.to_string_lossy().into_owned()],
            vec!["mp3".to_string()],
        )
        .unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].file_name, "song.mp3");
        assert_eq!(fs::read(&imported[0].path).unwrap(), b"audio bytes");

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn reimporting_a_folder_skips_existing_tracks_and_adds_new_music() {
        let app_data = temporary_app_data();
        let source_dir = app_data.join("source");
        fs::create_dir_all(&source_dir).unwrap();
        let existing_source = source_dir.join("song.mp3");
        fs::write(&existing_source, b"existing audio").unwrap();

        let imported = import_tracks_into(
            app_data.clone(),
            vec![source_dir.to_string_lossy().into_owned()],
            vec!["mp3".to_string()],
        )
        .unwrap();
        assert_eq!(imported.len(), 1);

        let mut legacy_tracks = read_library(&app_data).unwrap();
        legacy_tracks[0].source_path = None;
        let mut duplicate_track = legacy_tracks[0].clone();
        duplicate_track.id = "legacy-duplicate".to_string();
        let duplicate_path = app_data.join("music").join("legacy-duplicate.mp3");
        fs::copy(&legacy_tracks[0].path, &duplicate_path).unwrap();
        duplicate_track.path = duplicate_path.to_string_lossy().into_owned();
        legacy_tracks.push(duplicate_track);
        write_library(&app_data, &legacy_tracks).unwrap();
        let added_source = source_dir.join("new-song.mp3");
        fs::write(&added_source, b"new audio").unwrap();

        let reimported = import_tracks_into(
            app_data.clone(),
            vec![source_dir.to_string_lossy().into_owned()],
            vec!["mp3".to_string()],
        )
        .unwrap();
        assert_eq!(reimported.len(), 1);
        assert_eq!(reimported[0].file_name, "new-song.mp3");

        let saved_tracks = list_tracks_from(app_data.clone()).unwrap();
        assert_eq!(saved_tracks.len(), 2);
        assert!(saved_tracks.iter().all(|track| track.source_path.is_some()));
        assert!(!duplicate_path.exists());

        fs::remove_dir_all(app_data).unwrap();
    }
}
