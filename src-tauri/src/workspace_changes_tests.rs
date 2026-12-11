use super::*;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("omni-diff-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        Self(canonical_path(&root))
    }

    fn write(&self, path: &str, content: impl AsRef<[u8]>) {
        let target = self.0.join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(target, content).unwrap();
    }

    fn capture(&self, path: &str) {
        capture_filemod_target(&self.0.join(path), self.0.to_str());
    }

    async fn git(&self, args: &[&str]) {
        let args: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
        ensure_success(run_git_discovery(&self.0, &args).await.unwrap(), "fixture").unwrap();
    }

    async fn begin(&self) -> String {
        begin_workspace_changes(self.0.to_string_lossy().into_owned())
            .await
            .unwrap()
            .unwrap()
    }

    async fn finish(&self, id: String) -> WorkspaceChangesSummary {
        finish_workspace_changes(id, vec![]).await.unwrap().unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let temporary = canonical_path(&std::env::temp_dir());
        assert_eq!(self.0.parent(), Some(temporary.as_path()));
        assert!(self
            .0
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("omni-diff-test-"));
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[tokio::test]
async fn git_snapshot_excludes_prior_edits_preserves_index_and_merges_writes() {
    let fixture = Fixture::new();
    fixture.git(&["init", "--quiet"]).await;
    fixture.write("changed.txt", "staged version\n");
    fixture.write("untouched.txt", "staged\n");
    fixture.write("deleted.txt", "delete this\n");
    fixture.git(&["add", "--all"]).await;
    fixture.write("changed.txt", "user uncommitted edit\n");
    fixture.write("untouched.txt", "keep user edit\n");
    fixture.write("already untracked.txt", "keep untracked\n");
    let index = fs::read(fixture.0.join(".git/index")).unwrap();
    let id = fixture.begin().await;
    fixture.write("changed.txt", "intermediate edit\n");
    fixture.write("changed.txt", "final edit\n");
    fixture.write("新增 文件.txt", "new file\nsecond line\n");
    fs::remove_file(fixture.0.join("deleted.txt")).unwrap();
    let summary = fixture.finish(id).await;
    assert_eq!(summary.total, 3);
    assert_eq!((summary.added, summary.deleted), (3, 2));
    let changed = summary
        .files
        .iter()
        .find(|file| file.path == "changed.txt")
        .unwrap();
    let diff = changed.diff_content.as_deref().unwrap();
    assert!(diff.contains("-user uncommitted edit"));
    assert!(diff.contains("+final edit"));
    assert!(!diff.contains("intermediate edit"));
    assert_eq!(fs::read(fixture.0.join(".git/index")).unwrap(), index);
}

#[tokio::test]
async fn captured_ignored_files_are_merged_and_restored_tracked_files_stay_absent() {
    let fixture = Fixture::new();
    fixture.git(&["init", "--quiet"]).await;
    fixture.write(".gitignore", "*.ignored\n");
    fixture.write("tracked.txt", "baseline\n");
    fixture.write("edited.ignored", "before ignored\n");
    fixture.write("restored.ignored", "keep\n");
    fixture.git(&["add", "--all"]).await;
    let id = fixture.begin().await;
    fixture.capture("edited.ignored");
    fixture.write("edited.ignored", "middle ignored\n");
    fixture.capture("edited.ignored");
    fixture.write("edited.ignored", "final ignored\n");
    fixture.capture("restored.ignored");
    fixture.write("restored.ignored", "temporary\n");
    fixture.write("restored.ignored", "keep\n");
    fixture.write("tracked.txt", "shell intermediary\n");
    fixture.capture("tracked.txt");
    fixture.write("tracked.txt", "baseline\n");
    fixture.write("shell-only.ignored", "uncaptured\n");
    let summary = fixture.finish(id).await;
    assert_eq!(summary.total, 1);
    assert_eq!(summary.files[0].path, "edited.ignored");
    let diff = summary.files[0].diff_content.as_deref().unwrap();
    assert!(diff.contains("-before ignored"));
    assert!(diff.contains("+final ignored"));
}

#[tokio::test]
async fn ordinary_directories_track_binary_changes_new_paths_and_size_limits() {
    let fixture = Fixture::new();
    let other = Fixture::new();
    fixture.write("restored.txt", "original\n");
    fixture.write("binary.dat", [0, 1, 2]);
    let id = fixture.begin().await;
    let other_id = other.begin().await;
    fixture.capture("folder/new.txt");
    fixture.write("folder/new.txt", "first\n");
    fixture.capture("folder/new.txt");
    fixture.write("folder/new.txt", "final\n");
    fixture.capture("restored.txt");
    fixture.write("restored.txt", "changed\n");
    fixture.write("restored.txt", "original\n");
    fixture.capture("binary.dat");
    fixture.write("binary.dat", [0, 3, 4]);
    fixture.capture("large.txt");
    fixture.write("large.txt", vec![b'a'; MAX_FILE_BYTES as usize + 1]);
    let summary = fixture.finish(id).await;
    assert_eq!(summary.total, 3);
    let created = summary
        .files
        .iter()
        .find(|file| file.path == "folder/new.txt")
        .unwrap();
    assert_eq!(created.status, "added");
    assert_eq!((created.additions, created.deletions), (1, 0));
    let binary = summary
        .files
        .iter()
        .find(|file| file.path == "binary.dat")
        .unwrap();
    assert_eq!(binary.unavailable_reason.as_deref(), Some("binary"));
    let large = summary
        .files
        .iter()
        .find(|file| file.path == "large.txt")
        .unwrap();
    assert_eq!(large.status, "added");
    assert_eq!(large.unavailable_reason.as_deref(), Some("oversized"));
    assert_eq!(other.finish(other_id).await.total, 0);
}
