"""Store transforms for FakeBrain.store_transform."""

from tests.helpers import paths


def drop_last_character_of_first_text():
    """A store that loses the last character of the first corpus text, so the
    stored text no longer joins to its fixture."""
    first = paths.corpus()[0]["text"]
    return lambda text: text[:-1] if text == first else text
