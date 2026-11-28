from pathlib import Path

import yaml

from triage_service.wrike.description import parse_description

T = yaml.safe_load((Path(__file__).resolve().parents[2] / "config" / "tracker.example.yaml")
                   .read_text(encoding="utf-8"))["sections"]


def test_headings_and_paragraphs():
    p = parse_description("<h2>Contesto</h2><p>Perché serve</p><h2>Criteri di accettazione</h2><ul><li>A</li><li>B</li></ul>", T)
    assert p.sections["context"].text() == "Perché serve"
    assert p.sections["acceptance_criteria"].items() == ["A", "B"]


def test_bold_lines_with_br_colon_and_case():
    p = parse_description("<b>Contesto:</b><br>Perché serve<br><strong>CRITERI DI ACCETTAZIONE</strong><ol><li>X</li></ol>", T)
    assert p.sections["context"].text() == "Perché serve"
    assert p.sections["acceptance_criteria"].items() == ["X"]


def test_nbsp_in_title():
    p = parse_description("<p><strong>Comportamento&nbsp;atteso :</strong></p><p>Compare</p>", T)
    assert p.sections["expected_behavior"].text() == "Compare"


def test_free_paragraph_is_not_a_criterion():
    p = parse_description("<p><b>Criteri di accettazione</b></p><p>testo libero</p><ul><li>X</li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["X"]


def test_bold_inside_sentence_is_not_a_title():
    p = parse_description("<b>Contesto</b><br>Questo è <b>Fuori scope</b> davvero", T)
    assert p.sections["context"].text() == "Questo è Fuori scope davvero" and "out_of_scope" not in p.sections


def test_unknown_title_ends_section():
    p = parse_description("<b>Contesto</b><br>a<br><b>Note</b><br>b", T)
    assert p.sections["context"].text() == "a"


def test_duplicate_section():
    p = parse_description("<b>Contesto</b><br>a<br><b>Contesto</b><br>b", T)
    assert p.duplicates == ["context"] and p.sections["context"].text() == "a"


def test_links_in_references():
    p = parse_description('<b>Riferimenti</b><br><a href="https://c/x">Delivery API</a><br><a href="https://c/y">https://c/y</a>', T)
    assert p.sections["references"].text().splitlines() == ["Delivery API (https://c/x)", "https://c/y"]


def test_colon_outside_bold_is_still_a_title():
    p = parse_description("<p><b>Contesto</b>:</p><p>Perché serve</p><p><b>Nota</b>: testo</p>", T)
    assert p.sections["context"].text() == "Perché serve\nNota: testo"


def test_list_items_wrapped_in_paragraphs():
    p = parse_description("<b>Criteri di accettazione</b><ul><li><p>uno</p></li><li><div>due</div></li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["uno", "due"]


def test_list_item_with_br_is_one_item():
    p = parse_description("<b>Criteri di accettazione</b><ul><li>uno<br>segue</li><li>due</li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["uno segue", "due"]


def test_nested_list_items():
    p = parse_description("<b>Criteri di accettazione</b><ul><li>uno<ul><li>sotto</li></ul></li><li>due</li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["uno", "sotto", "due"]


def test_plain_line_matching_expected_title_is_a_title():
    # HTML reale dell'editor Wrike quando il PO non mette il grassetto
    p = parse_description("Contesto<br />Perché serve<br /><br />Criteri di accettazione:<br />"
                          "<ul><li>A</li><li>B<br /></li></ul><br />fuori SCOPE<br />Niente", T)
    assert p.sections["context"].text() == "Perché serve"
    assert p.sections["acceptance_criteria"].items() == ["A", "B"]
    assert p.sections["out_of_scope"].text() == "Niente"


def test_plain_unknown_line_does_not_end_section():
    p = parse_description("Contesto<br />a<br />Note<br />b", T)
    assert p.sections["context"].text() == "a\nNote\nb"


def test_list_item_equal_to_title_is_not_a_title():
    p = parse_description("<b>Criteri di accettazione</b><ul><li>Contesto</li></ul>", T)
    assert p.sections["acceptance_criteria"].items() == ["Contesto"] and "context" not in p.sections
