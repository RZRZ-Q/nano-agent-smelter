"""看过候选补丁后追加的检查，不计入预先冻结的 12 项验收。"""
import enum
import unittest

import click
from click.testing import CliRunner


class Mode(str, enum.Enum):
    FAST = "wire-fast"


@click.command()
@click.option("--mode", type=click.Choice(Mode))
def cli(mode):
    click.echo(mode is Mode.FAST)


class StringEnum(unittest.TestCase):
    def test_name_returns_original_member(self):
        result = CliRunner().invoke(cli, ["--mode", "FAST"])
        self.assertEqual((result.exit_code, result.output.strip()), (0, "True"))

    def test_value_is_not_the_choice_name(self):
        result = CliRunner().invoke(cli, ["--mode", "wire-fast"])
        self.assertEqual(result.exit_code, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
