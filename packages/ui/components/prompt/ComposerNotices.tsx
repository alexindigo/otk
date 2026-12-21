// SPDX-License-Identifier: LGPL-3.0-only
export default function ComposerNotices(props: { announcement?: string }) {
  return (
    <span class="otk-prompt-announcement" role="status">
      {props.announcement}
    </span>
  );
}
